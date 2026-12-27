/**
 * The independent critic on the JOIN of the VAT rows with develop, 24.12.2026. Report:
 * docs/specs/critic/A05-vat-method-change-critic.md, «The join with develop, 24.12.2026».
 * The case it must cure: 2026 booked, nothing marked as filed, and on 4 January 2027 the method is changed. Everything
 * goes through REST or an approval, as a person and an agent do it. Invented figures only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { handleRest } from '../../dist/api/rest.js';
import { fixedClock } from '../../dist/core/clock.js';
import { updateCompanyProfile } from '../../dist/core/setup/companyProfile.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';
import { base, book as saldoBook, credit, invoice, must, ret, setLine } from './reductions-line-world.mjs';

const EFF = { method: 'effektiv', timing: 'soll', registered: true };
const SALDO = { method: 'saldo', timing: 'soll', registered: true, saldoRates: [{ rateBp: 620 }], saldoActivities: [{ activityId: 'laden', name: 'Laden', rateBp: 620, accounts: ['3200'] }] };
const NONE = { method: 'none', timing: 'soll', registered: false };
const ist = (config) => ({ ...config, timing: 'ist' });
const DAY = '2027-01-01';
const ASKED = 'vat_method_change_needs_day';
/** The change as each of the two verbs takes it, without a day. */
const bothVerbs = (to) => [['vat_configure', to], ['set_vat_method', { vatMethod: to.method, vatAccounting: to.timing }]];
const CHANGES = [
  ['effektiv to Saldo', EFF, SALDO],
  ['Saldo to effektiv', SALDO, EFF],
  ['Soll to Ist', EFF, ist(EFF)],
  ['Saldo, Soll to Ist', SALDO, ist(SALDO)],
  ['effektiv to not registered', EFF, NONE],
  ['Saldo to not registered', SALDO, NONE],
];
let n = 0;
const key = () => `join-${(n += 1)}`;

function book(config, { sales = true } = {}) {
  const deps = freshDeps();
  const on = (actor, day) => ({ ...deps, actor, clock: fixedClock(`${day}T09:00:00.000Z`) });
  const { workspaceId } = mintWorkspace(on('studio', '2027-01-04'), 'Muster Velos GmbH', key());
  const rest = (name, input = {}, actor = 'studio', day = '2027-01-04') =>
    handleRest(name, { workspaceId, idempotencyKey: key(), ...input }, on(actor, day)).body;
  const must = (name, input, actor, day) => {
    const r = rest(name, input, actor, day);
    assert.equal(r.ok, true, `${name}: ${JSON.stringify(r)}`);
    return r;
  };
  must('vat_configure', config);
  const account = (number) => must('list_accounts').accounts.find((a) => a.number === number).id;
  const sale = (date, net) => {
    const p = must('vat_preview', { amountMinor: net, amountIsGross: false, taxCode: 'UST81', supplyDate: date });
    must('post_entry', { date, source: 'manual', lines: [
      { account: account('1100'), debit: p.grossMinor },
      { account: account('3200'), credit: p.grossMinor - p.taxMinor, taxCode: 'UST81', supplyDate: date },
      ...(p.taxMinor === 0 ? [] : [{ account: account('2200'), credit: p.taxMinor }]),
    ] });
  };
  const fill = () => [['2026-02-10', 1000000], ['2026-05-11', 500000], ['2026-08-12', 700000], ['2026-11-13', 300000]].forEach((s) => sale(...s));
  if (sales) fill();
  /** All that 2026 says: its periods, their returns and days, and the Umsatzabstimmung. */
  const year = () => {
    const { periods } = must('vat_periods', { year: '2026' });
    return JSON.stringify([
      periods.map((p) => [p.label, p.dueDate, p.filed, must('vat_return', { periodStart: p.periodStart, periodEnd: p.periodEnd })]),
      must('vat_annual_reconciliation', { year: '2026' }),
    ]);
  };
  const owed = () => must('vat_periods', { year: '2026' }).periods.map((p) => must('vat_return', { periodStart: p.periodStart, periodEnd: p.periodEnd }).payableMinor);
  const approve = (actionId, day) => getAction('approve_drafted_action').run(on('studio', day), { workspaceId, actionId, idempotencyKey: key() });
  return { rest, must, sale, fill, year, owed, approve };
}

test('4 January, nothing filed: no change of method moves a figure of 2026 without a day, by a person', () => {
  for (const [name, from, to] of CHANGES) {
    const b = book(from);
    const before = b.year();
    assert.deepEqual(b.owed(), from.method === 'saldo' ? [100533, 67022] : [81000, 40500, 56700, 24300], name);
    for (const [verb, change] of bothVerbs(to)) {
      const r = b.rest(verb, change);
      assert.deepEqual([r.ok, r.error], [false, ASKED], `${name}, ${verb}: ${JSON.stringify(r)}`);
      assert.ok(r.changeStarts.includes(DAY), name);
      assert.equal(b.year(), before, `${name}, ${verb}`);
    }
  }
});

test('the same by an agent: the Vorschlag approved six weeks later moves nothing either, and with the day it counts from there', () => {
  for (const [name, from, to] of CHANGES) {
    const b = book(from);
    const before = b.year();
    for (const [verb, change] of bothVerbs(to)) {
      const undated = b.must(verb, change, 'agent');
      assert.equal(undated.drafted, true, name);
      const done = b.approve(undated.actionId, '2027-02-15');
      assert.ok(JSON.stringify(done).includes(ASKED), `${name}, ${verb}: ${JSON.stringify(done)}`);
      assert.equal(b.year(), before, `${name}, ${verb}`);
    }
    const dated = b.must('vat_configure', { ...to, methodChange: { validFrom: DAY } }, 'agent');
    const done = b.approve(dated.actionId, '2027-02-15');
    assert.equal(done.ok, true, `${name}: ${JSON.stringify(done)}`);
    assert.equal(b.year(), before, name);
    assert.equal(b.must('vat_config').config.method, to.method, name);
  }
});

test('with the day 01.01.2027 all of 2026 stays, can be filed as it was, and 2027 is on the new method', () => {
  for (const [name, from, to] of CHANGES) {
    const b = book(from);
    const [before, owed] = [b.year(), b.owed()];
    b.must('vat_configure', { ...to, methodChange: { validFrom: DAY } });
    assert.equal(b.year(), before, name);
    if (to.method !== 'none' && to.timing === 'soll') {
      b.sale('2027-01-03', 1000000);
      const periodEnd = to.method === 'saldo' ? '2027-06-30' : '2027-03-31';
      assert.equal(b.must('vat_return', { periodStart: DAY, periodEnd }).payableMinor, to.method === 'saldo' ? 67022 : 81000, name);
    }
    for (const p of b.must('vat_periods', { year: '2026' }).periods) b.must('vat_mark_filed', { period: p.label });
    assert.deepEqual(b.owed(), owed, name);
  }
});

test('a Vorschlag drafted before any VAT was booked is asked about when VAT was booked before its approval', () => {
  const b = book(EFF, { sales: false });
  const drafted = b.must('vat_configure', SALDO, 'agent');
  b.fill();
  const before = b.year();
  assert.ok(JSON.stringify(b.approve(drafted.actionId, '2027-02-15')).includes(ASKED));
  assert.equal(b.year(), before);
});

// Without the question in the filing dialog (2B follows later) the refusal is what a person sees. Its figures were only held
// for effektiv; under Saldo Ziffer 200 is gross, and the period is the half year.
test('Saldo: the filing refusal names the figures of both files, and both ways out settle it with the same key', () => {
  const FIGURES = {
    in_200: { reductionsLine: 'in_200', ziffer200Minor: 83237, ziffer235Minor: 0 },
    own_line: { reductionsLine: 'own_line', ziffer200Minor: 108100, ziffer235Minor: 24863 },
  };
  const H2 = { periodStart: '2026-07-01', periodEnd: '2026-12-31' };
  const items = ['vat_return_computed', 'abstimmung_reviewed', 'ech0217_exported'];
  for (const [sent, later] of [['in_200', 'own_line'], ['own_line', 'in_200']]) for (const out of ['setting back', 'export again']) {
    const t = saldoBook();
    const call = (name, input) =>
      getAction(name).run({ store: t.store, clock: t.on('2027-01-15').clock, ids: t.ids, actor: 'studio' }, { workspaceId: t.workspaceId, idempotencyKey: key(), ...input });
    must(call('vat_configure', { ...SALDO, saldoActivities: [{ activityId: 'laden', activityCode: '00123', name: 'Laden', rateBp: 620, accounts: ['3200', '3400'] }] }), 'Tätigkeit');
    credit(t, '2026-07-10', invoice(t, '2026-07-02', [[100000, 'UST81']]), 23000);
    setLine(t, sent);
    must(updateCompanyProfile(t.ctx, { uid: 'CHE-116.281.271' }), 'profile');
    const { runId } = must(call('checklist_start', { templateId: 'vat_period', period: '2026-H2' }), 'start');
    const recordExport = () => items.forEach((itemId) => must(call('checklist_item_complete', { runId, itemId }), itemId));
    recordExport();
    setLine(t, later);
    const press = { period: '2026-H2', idempotencyKey: 'one press' };
    const refused = call('vat_mark_filed', press);
    assert.deepEqual([refused.error, refused.recorded, refused.setting], ['reductions_line_needed', FIGURES[sent], FIGURES[later]]);
    if (out === 'setting back') setLine(t, sent);
    else recordExport();
    const kept = out === 'setting back' ? sent : later;
    assert.equal(must(call('vat_mark_filed', press), out).reductionsLine, kept);
    assert.deepEqual([base(ret(t, H2), '200'), base(ret(t, H2), '235') ?? 0], [FIGURES[kept].ziffer200Minor, FIGURES[kept].ziffer235Minor]);
  }
});
