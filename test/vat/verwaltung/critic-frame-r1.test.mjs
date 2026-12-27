/**
 * The independent critic of build 1 (the frame, A05 §2b.4), round 1. Harder fillings of the seams than `frame.test.mjs`, and probes for
 * the mutations that file let live. F1 to F5 are its findings, repaired; the ruling names them
 * (`docs/planning/lane-rulings/critic-frame-r1.md`). Invented data only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';

import { ACROSS_STORIES } from '../../../dist/core/vat/across/frame.js';
import { PERIOD_CHECKS } from '../../../dist/core/vat/checks/rows.js';
import { DUTY_RULES, listedPeriod } from '../../../dist/core/vat/dutyWindow.js';
import { OUTSIDE_SOURCES } from '../../../dist/core/vat/outsideTotals.js';
import { reversalMethodFindings, vatDays } from '../../../dist/core/vat/reversalDay.js';
import { SALDO_PLACERS } from '../../../dist/core/vat/saldoLine.js';
import { err, ok } from '../../../dist/core/result.js';
import { prevalidateMarkVatPeriodFiled, settleReductionsLine } from '../../../dist/core/vat/abrechnung.js';
import { cleanGitEnv } from '../../lib/git-env.mjs';
import { world, must } from '../paid-world.mjs';
import { book, velowerk } from '../velowerk-world.mjs';

const Q1 = { periodStart: '2026-01-01', periodEnd: '2026-03-31' };
const H1 = { periodStart: '2026-01-01', periodEnd: '2026-06-30' };
const H2 = { periodStart: '2026-07-01', periodEnd: '2026-12-31' };
const S1 = { periodStart: '2024-01-01', periodEnd: '2024-06-30' };

function filled(list, items, run) {
  list.push(...items);
  try {
    return run();
  } finally {
    list.splice(0, list.length);
  }
}
const lineOf = (w, entryId, n = 0) => w.store.db.prepare('SELECT id FROM journal_line WHERE entry_id = ? AND tax_code IS NOT NULL ORDER BY rowid').all(entryId)[n].id;
const on = (r, code) => ((l) => l && [l.baseMinor, l.taxMinor, l.rateBp])(must(r).lines.find((l) => l.code === code));
const split = (r) => r.saldoActivities.filter((a) => a.baseMinor !== 0).map((a) => [a.activityId, a.formLine, a.rateBp, a.baseMinor]);
const fileSum = (xml) => [...xml.matchAll(/turnover>(-?[\d.]+)</g)].reduce((n, m) => n + Math.round(Number(m[1]) * 100), 0);

/** Saldo with Reparatur 6,2 % on 3200 and Verkauf 3,7 % on 3400. */
function two(more = {}) {
  const w = world({ method: 'saldo', created: '2024-01-05T08:00:00.000Z' });
  must(w.call('update_company_profile', { uid: 'CHE-107.787.577', idempotencyKey: 'uid' }));
  must(w.call('vat_configure', { method: 'saldo', timing: 'soll', registered: true, idempotencyKey: 'two', saldoCorrection: true, saldoRates: [{ rateBp: 620 }, { rateBp: 370 }], saldoActivities: [{ activityId: 'rep', name: 'Reparatur', activityCode: '01001', rateBp: 620, accounts: ['3200'] }, { activityId: 'verk', name: 'Verkauf', activityCode: '01002', rateBp: 370, accounts: ['3400'] }], ...more }));
  return w;
}
/** A cash sale at 8,1 %; a negative net takes one back. */
const sold = (w, day, account, net) => w.book(day, ((t) => [['1000', net + t], [account, -net, 'UST81'], ['2200', -t]])(Math.round(net * 0.081)));
const REP = { activityId: 'rep', name: 'Reparatur', activityCode: '01001', position: 1 };
const places = (w, ...rows) => [() => ({ places: new Map(rows.map(([id, code, rateBp, activity = REP]) => [lineOf(w, id), { code, rateBp, activity }])) })];

test('outside the totals: one line of a booking with three in euro leaves with its own francs, and both sides still tie', () => {
  for (const fxRate of ['0.95', '0.8737', '1.1491']) {
    for (const n of [0, 1, 2]) {
      const w = book();
      const nets = [10013, 7777, 333];
      const tax = nets.map((x) => Math.round(x * 0.081));
      const gross = [...nets, ...tax].reduce((a, b) => a + b);
      const euro = { currency: 'EUR', fxRate };
      const out = must(w.post('2026-05-17', [['1100', gross], ...nets.map((x) => ['3200', -x, 'UST81']), ['2200', -(tax[0] + tax[1] + tax[2])]], euro)).entryId;
      const inn = must(w.post('2026-05-18', [...nets.map((x, i) => ['4400', x, i === 0 ? 'VST-I' : 'VST-M']), ['1171', tax[0]], ['1170', tax[1] + tax[2]], ['2000', -gross]], euro)).entryId;
      const all = must(w.ret());
      filled(OUTSIDE_SOURCES, [() => new Map([[lineOf(w, out, n), { block: 'x' }], [lineOf(w, inn, n), { block: 'x' }]])], () => {
        const r = must(w.ret());
        const [o, i] = r.outsideTotals;
        assert.deepEqual([r.reconciled, r.reconciliation.driftMinor, r.inputTaxCheck.driftMinor, r.inputTaxCheck.roundingMinor], [true, 0, 0, 0], `${fxRate} ${n}`);
        assert.deepEqual([r.totalTaxDueMinor + o.outputTaxMinor, r.totalInputTaxMinor + i.inputTaxMinor], [all.totalTaxDueMinor, all.totalInputTaxMinor]);
      });
    }
  }
});

test('outside the totals: a period whose only line is outside is not empty', () => {
  const w = world();
  const id = w.sale('2026-02-10', 100000);
  filled(OUTSIDE_SOURCES, [() => new Map([[lineOf(w, id), { block: 'first' }]]), () => new Map([[lineOf(w, id), { block: 'second' }]])], () => {
    const r = must(w.call('vat_return', Q1));
    assert.deepEqual([r.empty, r.totalTaxDueMinor, r.reconciled, r.outsideTotals.map((l) => l.block)], [false, 0, true, ['first']]);
  });
});

test('places: lines of one place add up, another rate or Ziffer of the same activity stays its own row, and a sum below zero is kept', () => {
  const w = two();
  sold(w, '2024-02-10', '3200', 100000);
  const [a, b, c] = [sold(w, '2024-02-12', '3200', 50000), sold(w, '2024-02-13', '3200', 20000), sold(w, '2024-02-14', '3200', -90000)];
  filled(SALDO_PLACERS, places(w, [a, '322', 590], [b, '322', 590]), () => {
    const r = w.call('vat_return', S1);
    assert.deepEqual([on(r, '322'), on(r, '323'), split(r)], [[75670, 4465, 590], [10810, 670, 620], [['rep', '323', 620, 10810], ['rep', '322', 590, 75670]]]);
  });
  filled(SALDO_PLACERS, places(w, [c, '322', 590], [a, '322', 620]), () => assert.deepEqual(split(w.call('vat_return', S1)), [['rep', '323', 620, 129720], ['rep', '322', 620, 54050], ['rep', '322', 590, -97290]]));
  filled(SALDO_PLACERS, places(w, [c, '322', 590]), () => {
    const r = w.call('vat_return', S1);
    assert.deepEqual(must(w.call('vat_bookings_export', S1)).sums.filter((x) => x.code.startsWith('32')).map((x) => [x.code, x.baseMinor]), [['322', -97290], ['323', 183770]]);
    // 1'837.70 at 6,2 % is 113.9374, minus 972.90 at 5,9 % is minus 57.4011: 56.5363, rounded once.
    assert.deepEqual([on(r, '322'), on(r, '323'), r.totalTaxDueMinor, on(r, '299')[0]], [[-97290, -5740, 590], [183770, 11394, 620], 5654, 86480]);
  });
});

test('places: the first rule and the first refusal win', () => {
  const w = two();
  const a = sold(w, '2024-02-12', '3200', 50000);
  filled(SALDO_PLACERS, [...places(w, [a, '322', 590]), ...places(w, [a, '332', 350])], () => assert.deepEqual([on(w.call('vat_return', S1), '322'), on(w.call('vat_return', S1), '332')], [[54050, 3189, 590], undefined]));
  filled(SALDO_PLACERS, ['one', 'two'].map((e) => () => ({ places: new Map(), refusal: err(e) })), () => assert.equal(w.call('vat_return', S1).error, 'one'));
});

test('places: under the Beiblatt a line of an earlier rate era with a place lifts the refusal, for itself alone', () => {
  const w = two();
  const old = (key) => must(w.call('post_entry', { date: '2026-02-01', description: 'x', source: 'manual', idempotencyKey: key, lines: [{ account: w.acc('1000'), debit: 107700 }, { account: w.acc('3200'), credit: 100000, taxCode: 'UST81', supplyDate: '2023-12-10' }, { account: w.acc('2200'), credit: 7700 }] })).entryId;
  const a = old('a');
  filled(SALDO_PLACERS, places(w, [a, '322', 590]), () => {
    const r = w.call('vat_return', H1);
    assert.deepEqual([on(r, '322'), split(r)], [[107700, 6354, 590], [['rep', '322', 590, 107700]]]);
    const b = old('b');
    const refused = w.call('vat_return', H1);
    assert.equal(refused.error, 'saldo_turnover_spans_rate_eras');
    assert.ok(!JSON.stringify(refused).includes(a) && b);
  });
});

test('places: under the highest rate the placed line keeps its own rate, the rest the highest, and the file carries both rows', () => {
  const w = two();
  must(w.call('vat_saldo_declaration_basis', { taxPeriod: '2026', basis: 'highest_rate', idempotencyKey: 'h' }));
  sold(w, '2026-02-10', '3200', 100000);
  const a = sold(w, '2026-02-12', '3400', 50000);
  filled(SALDO_PLACERS, places(w, [a, '323', 530]), () => {
    const r = must(w.call('vat_return', H1));
    assert.deepEqual([on(r, '323'), split(r)], [[162150, 9567, null], [['rep', '323', 620, 108100], ['rep', '323', 530, 54050]]]); // 67.022 + 28.6465
    const file = must(w.call('vat_export_ech0217', H1));
    assert.deepEqual([fileSum(file.xml), file.taxCrossCheck.reconciled], [162150, true]);
    const sums = must(w.call('vat_bookings_export', H1)).sums;
    assert.equal(sums.find((s) => s.code === '323').baseMinor, 162150);
  });
});

test('the duty window under Saldo with activities and own_line: a late credit note stands on 235 of the last period, in its split and nowhere else', () => {
  const w = velowerk({}, { handel: ['3800', '3805'] });
  w.do('settings_set', { key: 'vat.reductions_line', value: 'own_line' });
  const id = w.invoice([['3400', 200000]], '2026-06-10');
  w.now = '2026-07-05T09:00:00.000Z';
  const note = w.do('create_credit_note', { fromInvoiceId: id, mode: 'full' }).document.id;
  w.do('issue_credit_note', { creditNoteId: note });
  const late = w.store.db.prepare('SELECT posted_entry_id AS id FROM document WHERE id = ?').get(note).id;
  const rule = { id: 'end', countingDay: (_c, e) => (e.entry_id === late ? '2026-06-30' : undefined), countedElsewhere: (_c, s, e) => (e === '2026-06-30' ? { takes: [late], leaves: [] } : s === '2026-07-01' ? { takes: [], leaves: [late] } : undefined) };
  filled(DUTY_RULES, [rule], () => {
    const [a, b] = [w.ret(H1), w.ret(H2)];
    assert.deepEqual([on(a, '200')[0], on(a, '235')[0], on(a, '299')[0], a.totalTaxDueMinor, split(a)], [216200, 216200, 0, 0, []]);
    assert.deepEqual([b.empty, b.totalTaxDueMinor, on(b, '235')], [true, 0, undefined]);
  });
});

test('the duty window: a late line takes the way of the reductions of the month it counts in', () => {
  for (const [filedAs, now, on235] of [['in_200', 'own_line', undefined], ['own_line', 'in_200', 216200]]) {
    const w = velowerk();
    const id = w.invoice([['3400', 200000]], '2026-06-10');
    w.now = '2026-07-05T09:00:00.000Z';
    w.do('vat_mark_filed', { period: '2026-H1', reductionsLine: filedAs });
    w.do('settings_set', { key: 'vat.reductions_line', value: now });
    const note = w.do('create_credit_note', { fromInvoiceId: id, mode: 'full' }).document.id;
    w.do('issue_credit_note', { creditNoteId: note });
    const late = w.store.db.prepare('SELECT posted_entry_id AS id FROM document WHERE id = ?').get(note).id;
    const rule = { id: 'end', countingDay: (_c, e) => (e.entry_id === late ? '2026-06-30' : undefined), countedElsewhere: (_c, _s, e) => (e === '2026-06-30' ? { takes: [late], leaves: [] } : undefined) };
    assert.equal(on(w.ret(H2), '235')?.[0], now === 'own_line' ? 216200 : undefined, 'dated in July it follows the setting');
    filled(DUTY_RULES, [rule], () => assert.deepEqual([on(w.ret(H1).computed, '235')?.[0], on(w.ret(H1).computed, '299')[0]], [on235, 0], `June was filed ${filedAs}`));
  }
});

test('a span outside the duty answers what its rule says, two approvals refuse as before, and an agent is stopped before a Vorschlag', () => {
  const none = world({ method: 'none' });
  filled(DUTY_RULES, [{ id: 'o', outsideDuty: (_c, s) => ok({ outside: s }) }], () => assert.equal(none.call('vat_return', Q1).outside, '2026-01-01'));
  assert.equal(none.call('vat_return', Q1).error, 'needs_vat_config');

  const w = world({ method: 'saldo' });
  must(w.call('vat_configure', { method: 'saldo', timing: 'soll', registered: true, saldoGrant: { validFrom: '2026-04-01' }, asOf: '2026-04-01', saldoRates: [{ rateBp: 530 }], idempotencyKey: 'g' }));
  const refused = w.call('vat_return', H1);
  assert.deepEqual([refused.error, refused.generations.map((g) => g.ratesBp)], ['saldo_rates_changed_within_period', [[620], [530]]]);

  const e = world();
  const id = e.sale('2026-02-10', 100000);
  const lines = () => [{ entryId: id, lineId: lineOf(e, id), kind: 'original', differs: 'method', bookingDay: '2026-02-10', countingDay: '2026-02-10', originalDay: '2025-12-10', baseMinor: 1, taxMinor: 1, figures: {}, open: true, statement: null }];
  const ctx = { ...e.deps('agent'), workspaceId: e.workspaceId };
  filled(ACROSS_STORIES, [{ id: 'x', lines }], () => assert.equal(prevalidateMarkVatPeriodFiled(ctx, { period: '2026-Q1', idempotencyKey: 'p' }).error, 'lines_across_change_open'));
  assert.equal(prevalidateMarkVatPeriodFiled(ctx, { period: '2026-Q1', idempotencyKey: 'p' }), undefined);
});

test('the duty window: the regime of a reversal, its statement and the seal are read by the counting day', () => {
  const w = world({ created: '2025-01-05T08:00:00.000Z' });
  const sale = must(w.call('post_entry', { date: '2025-12-20', description: 'x', source: 'manual', idempotencyKey: 's', lines: [{ account: w.acc('1000'), debit: 108100 }, { account: w.acc('3200'), credit: 100000, taxCode: 'UST81', supplyDate: '2025-12-20' }, { account: w.acc('2200'), credit: 8100 }] })).entryId;
  must(w.call('vat_configure', { method: 'saldo', timing: 'soll', registered: true, saldoRates: [{ rateBp: 620 }], methodChange: { validFrom: '2026-01-01' }, idempotencyKey: 'to' }));
  const undone = w.storno(sale, '2026-07-10');
  must(w.call('state_reversal_method', { entryId: undone, answer: 'reversal_day', idempotencyKey: 'say' }));
  const counts = { [undone]: '2026-06-30', late: '2025-12-31', plain: '2026-06-30' };
  const line = (entry_id, date, reversed_day, supply_date = null) => ({ entry_id, date, reversed_day, supply_date, reverses_entry_id: sale, tax_code: 'UST81' });
  filled(DUTY_RULES, [{ id: 'd', countingDay: (_c, e) => counts[e.entry_id] }], () => {
    const days = vatDays({ ...w.deps(), workspaceId: w.workspaceId });
    assert.deepEqual(days.of(line(undone, '2026-07-10', '2025-12-20', '2025-12-20')), { day: '2026-06-30', regime: '2026-06-30' });
    assert.equal(days.open(line('late', '2026-01-20', '2025-11-10')), null, 'it counts under effektiv, as its sale did');
    assert.deepEqual(days.of(line('late', '2026-01-20', '2025-11-10')).day, '2025-11-10');
    assert.deepEqual(days.of(line('plain', '2026-07-10', '2026-02-10')).day, '2026-06-30');
  });

  const f = world();
  const id = f.sale('2026-04-20', 100000);
  f.file('2026-Q1');
  const lines = () => [{ entryId: id, lineId: lineOf(f, id), kind: 'original', differs: 'duty', bookingDay: '2026-04-20', countingDay: '2026-03-31', originalDay: '2026-03-10', baseMinor: 1, taxMinor: 1, figures: {}, open: true, statement: null }];
  filled(ACROSS_STORIES, [{ id: 'x', lines }], () => assert.equal(must(f.call('vat_return', Q1)).computed.ok, true, 'the month it counts in is sealed'));
});

test('a row of the checks in a filed period gets the kept form beside the return of today; a statement finds its line where it counts', () => {
  const w = world({ created: '2025-01-05T08:00:00.000Z' });
  w.sale('2026-02-10', 100000);
  w.file('2026-Q1');
  filled(PERIOD_CHECKS, [(_c, i) => ({ id: 'x', form: i.form.basis, computed: i.computed.basis ?? null, own: 'driftByEntry' in i.computed.reconciliation })], () =>
    assert.deepEqual(must(w.call('vat_period_checks', Q1)).checks, [{ id: 'x', form: 'kept', computed: null, own: true }]));

  const v = velowerk({}, {});
  const sale = must(v.try('post_entry', { date: '2026-01-10', source: 'manual', description: 'x', lines: [{ account: v.acc('1000'), debit: 108100 }, { account: v.acc('3200'), credit: 100000, taxCode: 'UST81', supplyDate: '2026-01-10' }, { account: v.acc('2200'), credit: 8100 }] })).entryId;
  v.now = '2027-08-01T09:00:00.000Z';
  v.do('vat_configure', { method: 'effektiv', timing: 'soll', registered: true, methodChange: { validFrom: '2027-01-01' } });
  const undone = v.storno(sale, '2027-07-10');
  const rule = { id: 'e', countingDay: (_c, e) => (e.entry_id === undone ? '2027-06-30' : undefined), countedElsewhere: (_c, s, e) => (s <= '2027-06-30' && e >= '2027-06-30' ? { takes: [undone], leaves: [] } : s > '2027-06-30' ? { takes: [], leaves: [undone] } : undefined) };
  filled(DUTY_RULES, [rule], () => v.do('state_reversal_method', { entryId: undone, answer: 'reversal_day' }));
});

test('tenancy: a rule that names a booking of another workspace brings nothing of it in', () => {
  const w = world();
  w.sale('2026-02-10', 100000);
  const x = world({ store: w.store, ids: w.ids, name: 'Fremde AG' });
  const foreign = x.sale('2026-05-10', 999900);
  const before = JSON.stringify(must(w.call('vat_return', Q1)));
  filled(DUTY_RULES, [{ id: 't', countedElsewhere: () => ({ takes: [foreign], leaves: [] }) }], () => {
    assert.equal(JSON.stringify(must(w.call('vat_return', Q1))), before);
    assert.equal(must(w.call('vat_period_checks', Q1)).difference, null);
  });
});

test('guard: no SET, array or SQL of flat rate methods beside the predicate', () => {
  const root = new URL('../../../', import.meta.url).pathname;
  const files = execFileSync('git', ['ls-files', 'src', 'app/src'], { cwd: root, encoding: 'utf8', env: cleanGitEnv() }).split('\n').filter((f) => /\.tsx?$/.test(f) && !/\.test\./.test(f) && f !== 'src/core/vat/flatRate.ts');
  const other = /\[\s*'(saldo|pauschal)'(\s*,\s*'(saldo|pauschal)')*\s*\]|(?:vat_)?method\s*(=|<>|IN\s*\()\s*'(saldo|pauschal)'/g;
  assert.deepEqual(files.flatMap((f) => [...readFileSync(root + f, 'utf8').matchAll(other)].map((m) => `${f}: ${m[0]}`)).filter((l) => !/orderUnit|words\.ts/.test(l)), []);
});

// --- Findings of round 1, repaired: each showed only once a seam is filled ----------------------------------------------

test('F1: the kept form of a filed period keeps the block of the lines outside the totals', () => {
  const w = world();
  w.sale('2026-02-10', 100000);
  const id = w.sale('2026-02-20', 40000);
  filled(OUTSIDE_SOURCES, [() => new Map([[lineOf(w, id), { block: 'declared_outside' }]])], () => {
    const before = must(w.call('vat_return', Q1)).outsideTotals;
    w.file('2026-Q1');
    assert.deepEqual(must(w.call('vat_return', Q1)).outsideTotals, before);
  });
});

test('F2: the file is refused, never short, when only one of the placed line and the period has an activity', () => {
  const w = two();
  sold(w, '2026-02-10', '3200', 100000);
  const a = sold(w, '2026-02-12', '3400', 50000);
  filled(SALDO_PLACERS, places(w, [a, '323', 530, null]), () => {
    const file = w.call('vat_export_ech0217', H1);
    assert.ok(!file.ok || fileSum(file.xml) === 162150, `the file declares ${file.ok && fileSum(file.xml)} of 162150`);
  });
});

test('F3: a file of 2024 with two rates carries a line of the earlier era beside them', () => {
  const w = two();
  sold(w, '2024-02-10', '3200', 100000);
  sold(w, '2024-02-11', '3400', 100000);
  const a = sold(w, '2024-02-12', '3200', 50000);
  filled(SALDO_PLACERS, places(w, [a, '322', 590]), () => assert.equal(fileSum(must(w.call('vat_export_ech0217', S1)).xml), 270250));
});

test('F4: a period in which the duty begins and ends takes the bookings of both rules', () => {
  const w = world();
  const [early, late] = [w.sale('2026-01-05', 10000), w.sale('2026-04-20', 20000)];
  w.sale('2026-02-10', 100000);
  const rules = [[early, (s) => s === '2026-01-15'], [late, (_s, e) => e === '2026-03-31']].map(([id, mine]) => ({ id, countedElsewhere: (_c, s, e) => (mine(s, e) ? { takes: [id], leaves: [] } : undefined) }));
  filled(DUTY_RULES, rules, () => assert.deepEqual(on(w.call('vat_return', { ...Q1, periodStart: '2026-01-15' }), '303'), [130000, 10530, 810]));
});

test('F5: an open line refuses although another story lists the same line as information', () => {
  const w = world();
  const id = w.sale('2026-02-10', 100000);
  const story = (open) => ({ id: String(open), lines: () => [{ entryId: id, lineId: lineOf(w, id), kind: 'original', differs: 'duty', bookingDay: '2026-02-10', countingDay: '2026-02-10', originalDay: '2025-12-10', baseMinor: 100000, taxMinor: 8100, figures: {}, open, statement: null }] });
  filled(ACROSS_STORIES, [story(false), story(true)], () => assert.equal(w.call('vat_return', Q1).error, 'lines_across_change_open'));
});

test('F2: the file is refused as well when only the placed line has an activity, or a half that nets to zero hides a part without one', () => {
  const one = world({ method: 'saldo', created: '2024-01-05T08:00:00.000Z' });
  must(one.call('update_company_profile', { uid: 'CHE-107.787.577', idempotencyKey: 'uid' }));
  sold(one, '2026-02-10', '3200', 100000);
  const a = sold(one, '2026-02-12', '3200', 50000);
  filled(SALDO_PLACERS, places(one, [a, '323', 530]), () => assert.equal(one.call('vat_export_ech0217', H1).error, 'saldo_activity_id_required'));
  const w = two();
  sold(w, '2026-02-10', '3200', 100000);
  const [b, c] = [sold(w, '2026-02-12', '3200', 50000), sold(w, '2026-02-13', '3200', -50000)];
  filled(SALDO_PLACERS, places(w, [b, '323', 530, null], [c, '323', 530]), () => assert.equal(w.call('vat_export_ech0217', H1).error, 'saldo_activity_id_required'));
});

test('F3: a second rate on one Ziffer is still refused in a file of 2024', () => {
  const w = two();
  sold(w, '2024-02-10', '3200', 100000);
  sold(w, '2024-02-11', '3400', 100000);
  const a = sold(w, '2024-02-12', '3200', 50000);
  filled(SALDO_PLACERS, places(w, [a, '323', 530]), () => assert.equal(w.call('vat_export_ech0217', S1).error, 'ambiguous_rate_on_form_line'));
});

test('F4: each rule works on the period and the year the rule before it left', () => {
  const w = world();
  const rules = [{ id: 'begins', listed: (_c, _l, p) => ({ ...p, periodStart: '2026-01-15' }) }, { id: 'ends', listed: (_c, _l, p) => ({ ...p, periodEnd: '2026-03-20' }) }, { id: 'silent', listed: () => undefined }];
  filled(DUTY_RULES, rules, () => {
    const listed = listedPeriod({ ...w.deps(), workspaceId: w.workspaceId }, '2026-Q1');
    assert.deepEqual([listed.periodStart, listed.periodEnd], ['2026-01-15', '2026-03-20']);
  });
});

test('F6: placed lines that cancel leave no Ziffer, no row of the split and no row in the file', () => {
  const w = two();
  sold(w, '2024-02-10', '3200', 100000);
  const [a, b] = [sold(w, '2024-02-12', '3200', 50000), sold(w, '2024-02-13', '3200', -50000)];
  filled(SALDO_PLACERS, places(w, [a, '322', 590], [b, '322', 590]), () => {
    const r = must(w.call('vat_return', S1));
    assert.deepEqual([on(r, '322'), r.saldoActivities.some((x) => x.formLine === '322'), on(r, '323')], [undefined, false, [108100, 6702, 620]]);
    assert.doesNotMatch(must(w.call('vat_export_ech0217', S1)).xml, /turnover>0\.00</);
  });
});

// --- The four mutations round 1 left open -------------------------------------------------------

/** A cash sale of 1'000.00 that states the day of its Leistung on the line; its reversal carries it over. */
const supplied = (w, day, tax) => must(w.call('post_entry', { date: day, description: 'x', source: 'manual', idempotencyKey: day, lines: [{ account: w.acc('1000'), debit: 100000 + tax }, { account: w.acc('3200'), credit: 100000, taxCode: 'UST81', supplyDate: day }, { account: w.acc('2200'), credit: tax }] })).entryId;

/** Effektiv in 2025, Saldo in 2026, effektiv again from 2027. */
function thereAndBack() {
  const w = world({ created: '2025-01-05T08:00:00.000Z' });
  w.now = '2027-08-01T09:00:00.000Z';
  const sale = supplied(w, '2025-12-10', 8100);
  must(w.call('vat_configure', { method: 'saldo', timing: 'soll', registered: true, saldoRates: [{ rateBp: 620 }], methodChange: { validFrom: '2026-01-01' }, idempotencyKey: 'to' }));
  must(w.call('vat_configure', { method: 'effektiv', timing: 'soll', registered: true, methodChange: { validFrom: '2027-01-01' }, idempotencyKey: 'back' }));
  return { w, sale, ctx: { ...w.deps(), workspaceId: w.workspaceId } };
}

test('mutation: a reversal dated under one method and counting under another is listed, and its statement read, under the method it counts in', () => {
  const { w, sale, ctx } = thereAndBack();
  const undone = w.storno(sale, '2027-01-10');
  const rule = { id: 'end', countingDay: (_c, e) => (e.entry_id === undone ? '2026-12-31' : undefined), countedElsewhere: (_c, _s, e) => (e >= '2026-12-31' ? { takes: [undone], leaves: [] } : undefined) };
  filled(DUTY_RULES, [rule], () => {
    const [f] = reversalMethodFindings(ctx, '2026-07-01', '2026-12-31');
    // Under Saldo the day of the sale cannot be computed; under the method of its own date it could.
    assert.deepEqual([f.entryId, f.method, f.supplyMethod, f.supplyDayComputable], [undone, 'saldo', 'effektiv', false]);
    w.store.db.prepare("INSERT INTO vat_reversal_statement (id, workspace_id, entry_id, answer, idempotency_key, actor, recorded_at) VALUES ('st', ?, ?, 'supply_day', 'st', 'studio', '2027-01-11')").run(w.workspaceId, undone);
    const line = { entry_id: undone, date: '2027-01-10', reversed_day: '2025-12-10', supply_date: '2025-12-10', reverses_entry_id: sale, tax_code: 'UST81' };
    assert.equal(reversalMethodFindings(ctx, '2026-07-01', '2026-12-31')[0].statement, null, 'the statement counts for nothing under Saldo');
    assert.deepEqual(vatDays(ctx).of(line), { day: '2025-12-10', regime: '2025-12-10' }, 'so the line reads as if nobody had stated anything');
  });
});

test('mutation: the refusal over the rate eras names no reversal whose line has a place', () => {
  const w = world({ created: '2023-01-05T08:00:00.000Z' });
  const [x, y] = ['2023-12-10', '2023-12-11'].map((d) => supplied(w, d, 7700));
  must(w.call('vat_configure', { method: 'saldo', timing: 'soll', registered: true, saldoRates: [{ rateBp: 620 }], methodChange: { validFrom: '2026-01-01' }, idempotencyKey: 'to' }));
  const [a, b] = [w.storno(x, '2026-02-01'), w.storno(y, '2026-02-02')];
  assert.deepEqual(w.call('vat_return', H1).reversals?.map((r) => r.entryId), [a, b]);
  filled(SALDO_PLACERS, places(w, [a, '322', 590]), () => assert.deepEqual(w.call('vat_return', H1).reversals.map((r) => r.entryId), [b]));
});

test('mutation: the way of the reductions is asked for the days the duty leaves of the period', () => {
  const w = velowerk();
  const id = w.invoice([['3400', 200000]], '2026-01-10');
  w.now = '2026-02-05T09:00:00.000Z';
  w.do('issue_credit_note', { creditNoteId: w.do('create_credit_note', { fromInvoiceId: id, mode: 'full' }).document.id });
  w.now = '2026-08-01T09:00:00.000Z';
  const ctx = { ...w.deps(), workspaceId: w.workspaceId };
  const settled = () => settleReductionsLine(ctx, { period: '2026-H1', idempotencyKey: 'x' });
  assert.equal(settled().input.reductionsLine, 'in_200');
  filled(DUTY_RULES, [{ id: 'begins', listed: (_c, _l, p) => ({ ...p, periodStart: '2026-03-01' }) }], () => assert.equal(settled().input.reductionsLine, undefined, 'the credit note of February lies before the duty'));
});
