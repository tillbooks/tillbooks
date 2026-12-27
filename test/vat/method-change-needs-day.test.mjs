/**
 * A05 US-A05.9 (V3 and V4 of 24.12.2026): once VAT is booked, a change of the method, of the timing, or «not registered» needs the
 * day it counts from, or the reason why the entry on record was wrong. What must hold: no open return moves unasked, the free
 * set-up before VAT stays, and `accept` is the TILL of before. Driven through the registry, invented figures only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';
import { fixedClock } from '../../dist/core/clock.js';

const KEY = 'vat.undated_method_change';
const Q1 = { periodStart: '2026-01-01', periodEnd: '2026-03-31' };
let n = 0;
const key = () => `mnd-${(n += 1)}`;
const EFF = { method: 'effektiv', timing: 'soll', registered: true };
const SALDO = { method: 'saldo', timing: 'soll', registered: true, saldoRates: [{ rateBp: 620 }], saldoActivities: [{ activityId: 'laden', name: 'Laden', rateBp: 620, accounts: ['3200'] }] };
const H1 = { periodStart: '2026-01-01', periodEnd: '2026-06-30' };
const NONE = { method: 'none', timing: 'soll', registered: false };

function book({ booked = true, deps = freshDeps(), config = EFF } = {}) {
  deps.actor = 'studio';
  deps.clock = fixedClock('2026-05-20T09:00:00.000Z');
  const { workspaceId } = mintWorkspace(deps, 'Muster Velos GmbH', key());
  const run = (name, input = {}) => getAction(name).run(deps, { workspaceId, idempotencyKey: key(), ...input });
  const must = (name, input) => {
    const r = run(name, input);
    assert.equal(r.ok, true, `${name}: ${JSON.stringify(r)}`);
    return r;
  };
  const acc = (number) => must('list_accounts').accounts.find((a) => a.number === number).id;
  const sale = (date, net = 1000000) => {
    const p = must('vat_preview', { amountMinor: net, amountIsGross: false, taxCode: 'UST81', supplyDate: date });
    return must('post_entry', { date, source: 'manual', lines: [
      { account: acc('1100'), debit: p.grossMinor },
      { account: acc('3200'), credit: p.grossMinor - p.taxMinor, taxCode: 'UST81', supplyDate: date },
      ...(p.taxMinor === 0 ? [] : [{ account: acc('2200'), credit: p.taxMinor }]),
    ] });
  };
  must('vat_configure', config);
  if (booked) sale('2026-02-10');
  const payable = (p = Q1) => must('vat_return', p).payableMinor;
  const rows = () => deps.store.db.prepare('SELECT vat_method, vat_accounting, vat_registered FROM workspace WHERE id = ?').get(workspaceId);
  const count = (table) => deps.store.db.prepare(`SELECT COUNT(*) AS c FROM ${table} WHERE workspace_id = ?`).get(workspaceId).c;
  return { deps, workspaceId, run, must, sale, payable, rows, count };
}

test('US-A05.9: with VAT booked, method, timing and «not registered» without a day are asked about, and nothing moves', () => {
  for (const [to, changed] of [[SALDO, ['method']], [{ ...EFF, timing: 'ist' }, ['timing']], [NONE, ['method']]]) {
    const b = book();
    const [before, owed] = [{ ...b.rows() }, b.payable()];
    assert.equal(owed, 81000);
    const r = b.run('vat_configure', to);
    assert.deepEqual([r.ok, r.error, r.changed, r.setting], [false, 'vat_method_change_needs_day', changed, KEY]);
    assert.deepEqual([r.vatBookedFrom, r.vatBookedThrough, r.changeStarts], ['2026-02-10', '2026-02-10', ['2025-01-01', '2026-01-01', '2027-01-01']]);
    assert.deepEqual(r.correctionStarts, ['start']);
    assert.match(r.hint, /methodChange.*methodCorrection/s);
    assert.deepEqual([{ ...b.rows() }, b.payable(), b.count('vat_method_era'), b.count('vat_method_correction'), b.count('vat_saldo_generation')], [before, owed, 0, 0, 0]);
    // The set-up verb is the same question and names the verb that can answer it.
    const s = b.run('set_vat_method', { vatMethod: to.method, vatAccounting: to.timing });
    assert.equal(s.error, 'vat_method_change_needs_day');
    assert.match(s.hint, /vat_configure/);
    assert.deepEqual({ ...b.rows() }, before);
  }
});

test('US-A05.9: before VAT is booked everything is free, and saving the same again is no change', () => {
  const b = book({ booked: false });
  for (const to of [SALDO, NONE, EFF]) b.must('vat_configure', to);
  b.must('set_vat_method', { vatMethod: 'saldo', vatAccounting: 'soll' });
  const same = book();
  same.must('vat_configure', { ...EFF, vatNumber: 'CHE-116.281.271 MWST' });
  same.must('set_vat_method', { vatMethod: 'effektiv', vatAccounting: 'soll' });
  assert.equal(same.payable(), 81000);
});

test('US-A05.9: a dated change keeps the periods before it, every offered day is taken, and the config names the day', () => {
  for (const day of book().run('vat_configure', SALDO).changeStarts) {
    const b = book();
    b.must('vat_configure', { ...SALDO, methodChange: { validFrom: day } });
    assert.equal(b.payable(day <= '2026-01-01' ? { periodStart: '2026-01-01', periodEnd: '2026-06-30' } : Q1), day <= '2026-01-01' ? 67022 : 81000, day);
    assert.equal(b.must('vat_config').config.methodValidFrom, day);
  }
  const left = book();
  left.must('vat_configure', { ...NONE, methodChange: { validFrom: '2027-01-01' } });
  assert.deepEqual([left.payable(), left.must('vat_periods', { year: '2026' }).periods.length], [81000, 4]);
});

test('US-A05.9: a wrong entry is put right for every open period, and its reason is kept, once, for this company only', () => {
  const b = book();
  const other = book({ deps: b.deps });
  const input = { ...SALDO, methodCorrection: { reason: '  Die ESTV hat den Saldosteuersatz ab Beginn bewilligt.  ' }, idempotencyKey: 'mnd-fix' };
  const first = b.must('vat_configure', input);
  assert.deepEqual(b.must('vat_configure', input), first);
  assert.equal(b.payable({ periodStart: '2026-01-01', periodEnd: '2026-06-30' }), 67022);
  const [c, ...more] = b.must('vat_config').config.methodCorrections;
  assert.equal(more.length, 0);
  assert.deepEqual([c.countsFrom, c.fromMethod, c.toMethod, c.reason, c.actor], [null, 'effektiv', 'saldo', 'Die ESTV hat den Saldosteuersatz ab Beginn bewilligt.', 'studio']);
  assert.deepEqual([other.must('vat_config').config.methodCorrections, other.payable()], [undefined, 81000]);
  const { db } = b.deps.store;
  assert.equal(db.prepare("SELECT COUNT(*) AS c FROM audit_log WHERE entity_kind = 'vat_method_correction' AND workspace_id = ?").get(b.workspaceId).c, 1);
  assert.throws(() => db.exec("UPDATE vat_method_correction SET reason = 'x'"), /append_only/);
  assert.throws(() => db.exec('DELETE FROM vat_method_correction'), /append_only/);
});

test('US-A05.9: a correction needs its reason, is never a dated change too, and moves nothing that is filed', () => {
  const b = book();
  for (const reason of ['', '   ', undefined, 7]) assert.equal(b.run('vat_configure', { ...SALDO, methodCorrection: { reason } }).error, 'reason_required');
  assert.equal(b.run('vat_configure', { ...SALDO, methodCorrection: { reason: 'x' }, methodChange: { validFrom: '2027-01-01' } }).error, 'invalid_input');
  // An `ok` that moves nothing would hide the fault.
  assert.equal(b.run('vat_configure', { ...EFF, methodCorrection: { reason: 'gleich' } }).error, 'vat_method_correction_moves_nothing');
  assert.equal(b.run('vat_configure', { ...SALDO, methodCorrection: { reason: 'x', validFrom: '2026-01-01' } }).error, 'vat_method_correction_needs_start');
  assert.equal(b.count('vat_method_correction'), 0);
  b.must('vat_mark_filed', { period: '2026-Q1' });
  for (const to of [SALDO, NONE]) {
    const r = b.run('vat_configure', { ...to, methodCorrection: { reason: 'war falsch' } });
    assert.deepEqual([r.error, r.changeStarts, r.correctionStarts], ['vat_method_change_undated', ['2027-01-01'], []]);
  }
  assert.deepEqual([b.payable(), b.count('vat_method_correction')], [81000, 0]);
});

test('US-A05.9: only VAT under the open method counts: after a dated change a correction ahead of its day is free', () => {
  const b = book();
  b.must('vat_configure', { ...SALDO, methodChange: { validFrom: '2027-01-01' } });
  b.must('vat_configure', { ...EFF });
  assert.equal(b.payable(), 81000);
});

test('US-A05.9: a figure entered by hand is VAT booked, and taken back it is not', () => {
  const b = book({ booked: false });
  b.must('settings_set', { key: 'vat.entered_boxes', value: true });
  const add = b.must('vat_box_add', { period: '2026-Q1', code: '900', amountMinor: 5000, note: 'Subvention' });
  assert.equal(b.run('vat_configure', NONE).error, 'vat_method_change_needs_day');
  b.must('vat_box_remove', { id: add.id ?? add.entry?.id });
  b.must('vat_configure', NONE);
});

test('US-A05.9: `accept` is the TILL of before, for one company, and the agent cannot set it', () => {
  const a = book();
  const other = book({ deps: a.deps });
  a.deps.actor = 'agent';
  assert.notEqual(a.run('settings_set', { key: KEY, value: 'accept' }).applied, true);
  a.deps.actor = 'studio';
  assert.equal(a.run('vat_configure', SALDO).error, 'vat_method_change_needs_day');
  a.must('settings_set', { key: KEY, value: 'accept' });
  a.must('vat_configure', SALDO);
  assert.equal(a.payable({ periodStart: '2026-01-01', periodEnd: '2026-06-30' }), 67022);
  assert.equal(other.run('vat_configure', SALDO).error, 'vat_method_change_needs_day');
});

test('US-A05.9: a day chosen wrongly is put right: from the start, or back to the method before and dated anew', () => {
  const plan = { ...SALDO, methodChange: { validFrom: '2027-01-01' } };
  const all = book();
  all.must('vat_configure', plan);
  const ask = all.run('vat_configure', { ...SALDO, methodCorrection: { reason: 'War Saldo ab Beginn' } });
  assert.deepEqual([ask.error, ask.correctionStarts], ['vat_method_correction_needs_start', ['start', '2027-01-01']]);
  all.must('vat_configure', { ...SALDO, methodCorrection: { reason: 'War Saldo ab Beginn', validFrom: 'start' } });
  assert.equal(all.payable(H1), 67022);
  const { config } = all.must('vat_config');
  assert.deepEqual([config.methodValidFrom, config.saldoValidFrom], [undefined, '0001-01-01']);
  // What the correction took away stays on record.
  const [{ replaced, countsFrom }] = config.methodCorrections;
  assert.deepEqual([countsFrom, replaced.methods.map((m) => [m.method, m.validTo])], [null, [['effektiv', '2026-12-31']]]);

  const anew = book();
  anew.must('vat_configure', plan);
  assert.equal(anew.run('vat_configure', { ...SALDO, methodChange: { validFrom: '2026-01-01' } }).error, 'vat_method_change_out_of_order');
  anew.must('vat_configure', EFF);
  assert.equal(anew.must('vat_config').config.methodValidFrom, undefined);
  anew.must('vat_configure', { ...SALDO, methodChange: { validFrom: '2026-01-01' } });
  assert.deepEqual([anew.payable(H1), anew.must('vat_config').config.methodValidFrom], [67022, '2026-01-01']);
});

test('US-A05.9: Saldo left from a day comes back without a new approval, planned or begun, with the same rates or others', () => {
  const planned = book({ config: SALDO });
  planned.must('vat_configure', { ...EFF, methodChange: { validFrom: '2027-01-01' } });
  planned.must('vat_configure', SALDO);
  assert.deepEqual([planned.payable(H1), planned.must('vat_config').config.saldoValidFrom, planned.count('vat_saldo_generation'), planned.count('vat_method_era')], [67022, '0001-01-01', 1, 0]);

  const begun = book({ config: SALDO });
  begun.must('vat_configure', { ...EFF, methodChange: { validFrom: '2026-01-01' } });
  assert.equal(begun.payable(), 81000);
  const ask = begun.run('vat_configure', SALDO);
  assert.deepEqual([ask.error, ask.correctionStarts], ['vat_method_change_needs_day', ['start', '2026-01-01']]);
  begun.must('vat_configure', { ...SALDO, methodCorrection: { reason: 'Falscher Klick', validFrom: '2026-01-01' } });
  assert.deepEqual([begun.payable(H1), begun.count('vat_saldo_generation'), begun.count('vat_method_era')], [67022, 1, 0]);

  const others = book({ config: SALDO });
  others.must('vat_configure', { ...EFF, methodChange: { validFrom: '2026-01-01' } });
  const low = { ...SALDO, saldoRates: [{ rateBp: 530 }], saldoActivities: [{ ...SALDO.saldoActivities[0], rateBp: 530 }] };
  others.must('vat_configure', { ...low, methodCorrection: { reason: 'Neuer Satz', validFrom: '2026-01-01' } });
  assert.equal(others.payable(H1), 57293);
  assert.deepEqual(others.must('vat_saldo_generations').generations.map((g) => [g.validFrom, g.validTo, g.rates[0].rateBp]), [['0001-01-01', '2025-12-31', 620], ['2026-01-01', null, 530]]);
});

test('US-A05.9: with a filed period a planned change is taken back freely, is kept on record, and the filed figure stands', () => {
  const b = book();
  b.must('vat_mark_filed', { period: '2026-Q1' });
  b.must('vat_configure', { ...SALDO, methodChange: { validFrom: '2027-01-01' } });
  assert.equal(b.run('vat_configure', { ...SALDO, methodCorrection: { reason: 'x', validFrom: 'start' } }).error, 'vat_method_correction_needs_start');
  b.must('vat_configure', EFF);
  const { config } = b.must('vat_config');
  assert.deepEqual([b.payable(), config.methodValidFrom, b.count('vat_method_era')], [81000, undefined, 0]);
  // Nobody was asked, so there is no reason, but what went is said.
  assert.deepEqual(config.methodCorrections.map((c) => [c.reason, c.countsFrom, c.replaced.methods.map((m) => [m.method, m.validFrom])]), [[null, '2027-01-01', [['saldo', '2027-01-01']]]]);
  // Once VAT is booked from that day on, it asks again.
  b.must('vat_configure', { ...SALDO, methodChange: { validFrom: '2027-01-01' } });
  b.sale('2027-02-10');
  assert.equal(b.run('vat_configure', EFF).error, 'vat_method_change_needs_day');
});

test('US-A05.9: the VAT of another company, a draft and a line without a code are not «VAT booked»; every year with VAT is offered', () => {
  const taxed = book();
  taxed.must('settings_set', { key: 'vat.entered_boxes', value: true });
  taxed.must('vat_box_add', { period: '2026-Q1', code: '900', amountMinor: 5000, note: 'Subvention' });
  const b = book({ booked: false, deps: taxed.deps });
  const acc = (number) => b.must('list_accounts').accounts.find((a) => a.number === number).id;
  b.must('post_entry', { date: '2026-02-10', source: 'manual', lines: [{ account: acc('1020'), debit: 5000 }, { account: acc('2800'), credit: 5000 }] });
  b.must('vat_configure', SALDO);
  b.must('vat_configure', NONE);
  b.must('vat_configure', EFF);
  b.sale('2023-05-10');
  assert.deepEqual(b.run('vat_configure', SALDO).changeStarts, ['2023-01-01', '2024-01-01', '2025-01-01', '2026-01-01', '2027-01-01']);
});

// --- the days of the approvals (`methodTimeline.ts`), through the verbs ---

const rate = (rateBp, more = {}) => ({ ...SALDO, saldoRates: [{ rateBp }], saldoActivities: [{ ...SALDO.saldoActivities[0], rateBp }], ...more });
const from = (validFrom) => ({ methodChange: { validFrom } });
const correct = (validFrom) => ({ methodCorrection: { reason: 'Falsch erfasst', validFrom } });
const approvals = (b) => b.must('vat_saldo_generations').generations.map((g) => [g.validFrom, g.validTo, g.rates[0].rateBp]);

/** Two approvals never share a day. */
function apart(b) {
  const list = approvals(b);
  list.forEach(([start, end], i) => {
    assert.ok(end === null || end >= start, JSON.stringify(list));
    if (i > 0) assert.ok(list[i - 1][1] !== null && list[i - 1][1] < start, `two approvals on ${start}: ${JSON.stringify(list)}`);
  });
}

test('US-A05.9: a method put right and dated anew leaves one approval a day (critic H1)', () => {
  const a = book({ config: SALDO });
  a.must('vat_configure', { ...EFF, ...from('2027-01-01') });
  a.must('vat_configure', { ...EFF, ...correct('start') });
  a.must('vat_configure', { ...SALDO, ...from('2026-01-01') });
  apart(a);
  assert.equal(a.payable(H1), 67022);

  const b = book({ config: SALDO, booked: false });
  b.must('vat_configure', EFF);
  b.must('vat_configure', { ...SALDO, ...from('2026-01-01') });
  b.sale('2026-02-10');
  b.must('vat_configure', rate(530, { saldoGrant: { validFrom: '2026-07-01' } }));
  b.must('vat_configure', { ...EFF, ...from('2027-01-01') });
  b.must('vat_configure', { ...SALDO, ...correct('2026-01-01') });
  apart(b);
  assert.equal(b.payable(H1), 67022);
});

test('US-A05.9: a method put right never moves the rates of days that were Saldo (critic H2)', () => {
  const a = book({ config: SALDO });
  a.must('vat_configure', rate(530, { saldoGrant: { validFrom: '2026-07-01' } }));
  a.must('vat_configure', { ...EFF, ...from('2027-01-01') });
  a.must('vat_configure', rate(530, correct('start')));
  assert.deepEqual([a.payable(H1), approvals(a)], [67022, [['0001-01-01', '2026-06-30', 620], ['2026-07-01', null, 530]]]);

  const b = book({ config: SALDO, booked: false });
  b.must('vat_configure', { ...EFF, ...from('2025-01-01') });
  b.must('vat_configure', { ...SALDO, ...from('2026-01-01') });
  b.sale('2026-02-10');
  b.must('vat_configure', rate(530, { saldoGrant: { validFrom: '2026-07-01' } }));
  b.must('vat_configure', { ...rate(530), timing: 'soll', ...correct('2025-01-01') });
  apart(b);
  assert.equal(b.payable(H1), 67022);
});

test('US-A05.9: after Saldo was left the config still says what was approved last, and coming back keeps codes and accounts (critic M2)', () => {
  const coded = rate(620, { saldoActivities: [{ ...SALDO.saldoActivities[0], activityCode: '00123' }] });
  for (const back of [{ ...SALDO }, { ...SALDO, saldoActivities: undefined }]) {
    const b = book({ config: coded });
    assert.equal(b.must('vat_config').config.saldoLastApproved, undefined);
    b.must('vat_configure', { ...EFF, ...from('2027-01-01') });
    const { config } = b.must('vat_config');
    assert.deepEqual([config.saldoRates, config.saldoLastApproved.validTo, config.saldoLastApproved.rates[0].rateBp, config.saldoLastApproved.activities[0].activityCode], [[], '2026-12-31', 620, '00123']);
    b.must('vat_configure', back);
    const now = b.must('vat_config').config;
    assert.deepEqual([now.saldoActivities.map((a) => [a.activityCode, a.accounts[0].number]), now.saldoLastApproved], [[['00123', '3200']], undefined]);
    assert.deepEqual([b.payable(H1), b.count('vat_saldo_generation')], [67022, 1]);
  }
});

test('US-A05.9: set_vat_method takes the same days as vat_configure (critic M3)', () => {
  const b = book({ config: SALDO });
  b.must('vat_configure', { ...EFF, ...from('2027-01-01') });
  b.must('set_vat_method', { vatMethod: 'saldo', vatAccounting: 'soll' });
  assert.deepEqual([b.payable(H1), approvals(b), b.count('vat_method_era')], [67022, [['0001-01-01', null, 620]], 0]);
  b.must('vat_configure', SALDO);
  // A book an older TILL left with Saldo and no open approval is put right by the next save.
  b.deps.store.db.prepare("UPDATE vat_saldo_generation SET valid_to = '2025-12-31' WHERE workspace_id = ?").run(b.workspaceId);
  b.must('vat_configure', SALDO);
  assert.deepEqual([b.payable(H1), approvals(b)], [67022, [['0001-01-01', null, 620]]]);
});

test('US-A05.9: a period filed under another method does not hold the approval fast (critic M4)', () => {
  const b = book({ config: SALDO, booked: false });
  b.must('vat_configure', EFF);
  b.sale('2026-02-10');
  b.must('vat_mark_filed', { period: '2026-Q1' });
  b.must('vat_configure', { ...SALDO, ...from('2027-01-01') });
  b.must('vat_configure', rate(530, { saldoCorrection: true }));
  assert.deepEqual([b.payable(), approvals(b).at(-1).slice(1)], [81000, [null, 530]]);
  // Filed under Saldo it does.
  const held = book({ config: SALDO });
  held.deps.clock = fixedClock('2026-08-20T09:00:00.000Z');
  held.must('vat_mark_filed', { period: '2026-H1' });
  assert.equal(held.run('vat_configure', rate(530, { saldoCorrection: true })).error, 'saldo_generation_filed');
  assert.equal(held.payable(H1), 67022);
});

test('US-A05.9: another method on the very day the open one starts is a correction once VAT is booked (critic L2)', () => {
  const b = book();
  b.must('vat_configure', { ...SALDO, ...from('2026-01-01') });
  const r = b.run('vat_configure', { ...EFF, ...from('2026-01-01') });
  assert.deepEqual([r.error, r.correctionStarts], ['vat_method_change_needs_day', ['start', '2026-01-01']]);
  assert.deepEqual([b.payable(H1), b.count('vat_method_correction')], [67022, 0]);
  b.must('settings_set', { key: KEY, value: 'accept' });
  b.must('vat_configure', { ...EFF, ...from('2026-01-01') });
  assert.equal(b.payable(), 81000);
});

test('US-A05.9: a correction beside other rates keeps the rates it took away, and a new name for a Tätigkeit is kept (critic L3, L4)', () => {
  const b = book({ config: SALDO });
  b.must('vat_configure', { ...rate(530), timing: 'ist', methodCorrection: { reason: 'Beides falsch' }, saldoCorrection: true });
  const [c] = b.must('vat_config').config.methodCorrections;
  assert.deepEqual([c.changed ?? c.toTiming, c.replaced.approvals.map((a) => a.rates[0].rateBp)], [c.changed ?? 'ist', [620]]);

  const named = book({ config: SALDO });
  named.must('vat_configure', { ...EFF, ...from('2027-01-01') });
  named.must('vat_configure', { ...SALDO, saldoActivities: [{ ...SALDO.saldoActivities[0], name: 'Velos und Zubehör' }] });
  assert.deepEqual([named.must('vat_config').config.saldoActivities[0].name, named.count('vat_saldo_generation')], ['Velos und Zubehör', 1]);
});

test('US-A05.9: a correction back to Saldo beside a later approval is refused, so no Saldo day is left without one (critic L6)', () => {
  const b = book({ config: SALDO });
  b.must('vat_configure', { ...EFF, ...from('2026-01-01') });
  const r = b.run('vat_configure', rate(530, { ...correct('2026-01-01'), saldoGrant: { validFrom: '2026-07-01' } }));
  assert.deepEqual([r.error, r.field, b.payable(), b.count('vat_method_correction')], ['invalid_input', 'saldoGrant', 81000, 0]);
});

test('US-A05.9: what counts as said and as booked: a draft is not, the way out of «not registered» asks nothing, and another company keeps its days (critic L1)', () => {
  const d = book({ booked: false });
  const acc = (number) => d.must('list_accounts').accounts.find((a) => a.number === number).id;
  d.must('save_draft', { date: '2026-02-10', source: 'manual', lines: [{ account: acc('1100'), debit: 108100 }, { account: acc('3200'), credit: 100000, taxCode: 'UST81', supplyDate: '2026-02-10' }, { account: acc('2200'), credit: 8100 }] });
  d.must('vat_configure', NONE);
  // No method before is no period before: nothing that stands can move, so the way out of «not registered» is free, once.
  d.sale('2026-03-10');
  d.must('vat_configure', EFF);
  assert.equal(d.run('vat_configure', NONE).error, 'vat_method_change_needs_day');

  const other = book({ deps: d.deps });
  const mine = book({ deps: d.deps });
  for (const b of [other, mine]) b.must('vat_configure', { ...SALDO, ...from('2027-01-01') });
  mine.must('vat_configure', { ...EFF });
  assert.deepEqual([mine.count('vat_method_era'), other.count('vat_method_era'), other.must('vat_config').config.methodValidFrom, other.payable()], [0, 1, '2027-01-01', 81000]);
});
