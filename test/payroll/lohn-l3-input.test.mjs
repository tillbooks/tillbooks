// @ts-nocheck
// Lohn L3: every field of every in-house payroll verb against a value of the wrong kind: a named refusal or a plain
// answer, never `unexpected_error`. And the gaps the code critic's mutants showed (report L10). SYNTHETIC BY CONSTRUCTION: every name, wage and rate is invented.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { setup } from './lohn-l3-critic-support.mjs';
import { paidWagesOf } from '../../dist/core/payroll/inhouse/bookFacts.js';
import { ACTIONS } from '../../dist/api/registry.js';

const WRONG = [{}, [], [{}], 7, -1.5, true, null, '', 'constructor', '__proto__', '9999-12-31', ' '];

test('no field of an in-house payroll verb takes a value of the wrong kind, or turns it into unexpected_error', (t) => {
  const w = setup(t);
  const { p1 } = w.fx.people;
  w.setting('payroll.multiple_employments', 'on');
  w.setting('payroll.custom_wagetypes', 'on');
  const uvg = w.call('payroll_insurer_set', { record: 'contract', kind: 'uvg', name: 'Muster Unfall', validFrom: '2026-01-01' });
  const bvg = w.call('payroll_insurer_set', { record: 'contract', kind: 'bvg', name: 'Muster Vorsorge', validFrom: '2026-01-01' });
  const pay = (more) => ({ employeeId: p1, preview: true, validFrom: '2026-01-01', ...more });
  const good = {
    payroll_person_pay_set: [
      pay({ kind: 'basis', basis: 'monthly', amountMinor: 500000 }),
      pay({ kind: 'recurring', direction: 'addition', label: 'Zulage', wagetypeNumber: '2200', amountMinor: 5000 }),
      pay({ kind: 'other_jobs', pct: '20' }),
      pay({ kind: 'bvg_plan', plan: 'Kader', contractId: bvg.contractId }),
      { employeeId: p1, preview: true, kind: 'ahv_waiver' },
      { employeeId: p1, preview: true, kind: 'small_wage' },
    ],
    payroll_insurer_set: [
      { record: 'contract', kind: 'ktg', name: 'Muster Taggeld', validFrom: '2026-01-01' },
      { record: 'rates', contractId: uvg.contractId, year: 2026, rates: [{ part: 'bu', employerPct: '0.5' }] },
      { record: 'link', contractId: uvg.contractId, employeeId: p1, code: 'A1', validFrom: '2026-01-01' },
    ],
    payroll_wagetype_set: [{ number: '2200', name: 'Provision' }],
    payroll_wagetype_retire: [{ number: '2200', reason: 'Beispiel' }],
    payroll_statutory_set: [{ key: 'ahv.rate_total_pct', year: 2026, value: '8.8', validFrom: '2026-07-01', note: 'Beispiel' }],
    payroll_person_pay_get: [{ employeeId: p1 }],
  };
  const own = readFileSync(new URL('../../src/api/payroll-inhouse-actions.ts', import.meta.url), 'utf8');
  const verbs = ACTIONS.filter((a) => own.includes(`      '${a.name}',\n`));
  assert.ok(verbs.length >= 10, `${verbs.length} verbs`);
  const bad = [];
  let asked = 0;
  for (const verb of verbs) {
    for (const base of good[verb.name] ?? [{}]) {
      for (const field of Object.keys(verb.inputSchema.properties)) {
        if (['workspaceId', 'idempotencyKey', 'agentReason'].includes(field)) continue;
        for (const value of WRONG) {
          asked += 1;
          const { body } = w.raw(verb.name, { ...base, [field]: value });
          // A field declared as a text and given something else is refused: SQLite would store it as another text.
          const type = [verb.inputSchema.properties[field].type].flat();
          const taken = body.ok === true && value !== null && typeof value !== 'string' && type.includes('string') && !type.includes('array') && !type.includes('number');
          if (taken || body.error === 'unexpected_error') bad.push(`${verb.name}.${field} = ${JSON.stringify(value)} (${base.kind ?? base.record ?? ''})`);
        }
      }
    }
  }
  assert.ok(asked > 1000, `${asked} calls`);
  assert.deepEqual(bad, []);
});

test('R-L52, §H-TENANT: only a wage payment of this workspace counts as a paid wage, an expense transfer does not', (t) => {
  const w = setup(t);
  const a = w.older(1, '1990-04-04');
  w.payWage(a, '2027-09', '2027-09-24');
  const item = w.fx.db.prepare('SELECT * FROM payroll_net_pay_items WHERE employee_id = ?').get(a);
  const run = w.fx.db.prepare('SELECT * FROM payroll_net_pay_runs WHERE id = ?').get(item.run_id);
  assert.deepEqual(paidWagesOf(w.ctx(), a), [{ month: '2027-09', paidOn: '2027-09-24' }]);
  // Planted rows: a later run whose only transfer to the person is an expense, and one of another workspace.
  w.fx.db.prepare("INSERT INTO workspace (id, name, base_currency, created_at) VALUES ('w-fremd', 'Fremd AG', 'CHF', '2026-01-01T00:00:00.000Z')").run();
  const plant = (table, row) => w.fx.db.prepare(`INSERT INTO ${table} (${Object.keys(row).join(', ')}) VALUES (${Object.keys(row).map(() => '?').join(', ')})`).run(...Object.values(row));
  plant('payroll_net_pay_runs', { ...run, id: 'run-spesen', run_month: '2027-10', idempotency_key: 'k-s', msg_id: 'M-S', pmt_inf_id: 'P-S' });
  plant('payroll_net_pay_items', { ...item, id: 'item-spesen', run_id: 'run-spesen', kind: 'spesen' });
  plant('payroll_net_pay_runs', { ...run, id: 'run-fremd', workspace_id: 'w-fremd', run_month: '2027-11', idempotency_key: 'k-f', msg_id: 'M-F', pmt_inf_id: 'P-F' });
  plant('payroll_net_pay_items', { ...item, id: 'item-fremd', workspace_id: 'w-fremd', run_id: 'run-fremd' });
  assert.deepEqual(paidWagesOf(w.ctx(), a), [{ month: '2027-09', paidOn: '2027-09-24' }]);
});

test('US-Q04.32, R-L63: a stated payment the book contradicts is refused and names what the book holds', (t) => {
  const w = setup(t);
  const [young, old] = [w.older(6, '1990-04-04'), w.older(7, '1960-03-02')];
  w.payWage(young, '2027-10', '2027-10-25');
  w.payWage(old, '2027-11', '2027-11-25');
  w.at('2027-11-28');
  const refused = (input) => {
    const { body } = w.raw('payroll_person_pay_set', { reason: 'Angabe der Person', ...input });
    return [body.error, body.field, body.lastPaidMonth ?? body.firstWagePaidOn];
  };
  assert.deepEqual(refused({ employeeId: young, kind: 'small_wage', lastPaidMonth: '2027-03' }), ['invalid_input', 'lastPaidMonth', '2027-10']);
  assert.deepEqual(refused({ employeeId: young, kind: 'small_wage', lastPaidMonth: '2027-12' }), ['invalid_input', 'lastPaidMonth', undefined]);
  assert.deepEqual(refused({ employeeId: old, kind: 'ahv_waiver', firstWagePaidOn: '2027-11-26' }), ['invalid_input', 'firstWagePaidOn', '2027-11-25']);
  // A statement that fills a gap of the book is taken.
  assert.equal(w.pay({ employeeId: young, kind: 'small_wage', lastPaidMonth: '2027-11', reason: 'Angabe der Person' }).validFrom, '2027-12-01');
  assert.equal(w.pay({ employeeId: old, kind: 'ahv_waiver', firstWagePaidOn: '2027-01-25', reason: 'Angabe der Person' }).validFrom, '2028-01-01');
});

test('US-Q04.31: plan_missing stops with the month after the reference age', (t) => {
  const w = setup(t);
  const a = w.older(2, '1962-05-15');
  w.basis(a, 600000, '2026-01-01');
  const codes = (day) => (w.get(a, day).warnings ?? []).map((x) => x.code);
  assert.deepEqual([codes('2027-05-31'), codes('2027-06-01')], [['plan_missing'], []]);
});

test('US-Q04.42: the year opening leaves out an archived person, and the reminder one who reaches the reference age in December', (t) => {
  const w = setup(t);
  w.setting('payroll.freibetrag_reminder', 'on');
  const [gone, december, november] = [w.older(3, '1960-03-02'), w.older(4, '1962-12-10'), w.older(5, '1962-11-10')];
  w.at('2027-01-04');
  w.pay({ employeeId: gone, kind: 'ahv_waiver' });
  const list = (year) => w.call('payroll_year_open', { year });
  const asked = (year) => list(year).askAboutFreibetrag.map((p) => p.employeeId);
  assert.equal(list(2028).waiversCarried, 1);
  assert.deepEqual([asked(2027).includes(november), asked(2027).includes(december), asked(2028).includes(december)], [true, false, true]);
  w.fx.db.prepare('UPDATE employee SET archived = 1 WHERE id = ?').run(gone);
  assert.equal(list(2028).waiversCarried, 0);
  assert.ok(!asked(2028).includes(gone));
});

test('US-Q04.30: every write of a pay row leaves one line in the payroll audit chain', (t) => {
  const w = setup(t, { live: true });
  const { p1 } = w.fx.people;
  const lines = () => w.fx.db.prepare("SELECT entity_id, action FROM audit_log WHERE workspace_id = ? AND entity_kind = 'payroll_person_pay' ORDER BY rowid").all(w.fx.workspaceId).map((r) => [r.entity_id, r.action]);
  const first = w.basis(p1, 500000, '2026-01-01').personPayId;
  const second = w.pay({ employeeId: p1, replaces: first, amountMinor: 510000, reason: 'Tippfehler' }).personPayId;
  const third = w.pay({ employeeId: p1, replaces: second, withdraw: true, reason: 'Irrtum' }).personPayId;
  assert.deepEqual(lines(), [[first, 'set'], [second, 'correct'], [third, 'withdraw']]);
});
