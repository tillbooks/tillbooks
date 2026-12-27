/**
 * A05 §2b.4, build 1: the frame the repairs of a change stand on. It moves no figure: every seam is empty. The tests put an invented
 * filling into a seam, one at a time, and read what the return, the checks, the statement, the export and the mark do with it, so a
 * later story fills a file and opens none of them.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';

import { getAction } from '../../../dist/api/registry.js';
import { ACROSS_STORIES, acrossAnswers, linesAcrossChange, withAcrossInputs } from '../../../dist/core/vat/across/frame.js';
import { PERIOD_CHECKS } from '../../../dist/core/vat/checks/rows.js';
import { FILE_GATES, MARK_GATES } from '../../../dist/core/vat/gates.js';
import { OUTSIDE_SOURCES } from '../../../dist/core/vat/outsideTotals.js';
import { countedElsewhere, countedIn, countingDayOf, DUTY_RULES, listedPeriod, returnOutsideDuty } from '../../../dist/core/vat/dutyWindow.js';
import { SALDO_PLACERS, saldoPlaces, saldoTaxOf } from '../../../dist/core/vat/saldoLine.js';
import { statementAnswers } from '../../../dist/core/vat/reversalDay.js';
import { err, ok } from '../../../dist/core/result.js';
import { world, must } from '../paid-world.mjs';

const Q1 = { periodStart: '2026-01-01', periodEnd: '2026-03-31' };
const H1 = { periodStart: '2026-01-01', periodEnd: '2026-06-30' };
const src = (file) => readFileSync(new URL(`../../../src/core/vat/${file}`, import.meta.url), 'utf8');

/** Puts `item` into a seam's list for one run. */
function filled(list, item, run) {
  list.push(item);
  try {
    return run();
  } finally {
    list.splice(list.indexOf(item), 1);
  }
}
const lineOf = (w, entryId) => w.store.db.prepare('SELECT id FROM journal_line WHERE entry_id = ? AND tax_code IS NOT NULL').get(entryId).id;
const line = (w, entryId, more = {}) => ({
  entryId, lineId: lineOf(w, entryId), kind: 'correction', differs: 'approval', bookingDay: '2026-02-10', countingDay: '2026-02-10', originalDay: '2025-11-10',
  baseMinor: -100000, taxMinor: -8100, figures: { reversal_day: { code: '303', rateBp: 810, baseMinor: -100000, taxMinor: -8100 } }, open: true, statement: null, ...more,
});
const figure = (r, code) => r.lines.find((l) => l.code === code);
const export_ = (w, span) => w.call('vat_export_ech0217', span);
const uid = (w) => must(w.call('update_company_profile', { uid: 'CHE-107.787.577', idempotencyKey: 'uid' }));

test('every seam is empty, and the answers carry the two empty lists', () => {
  assert.deepEqual([ACROSS_STORIES.length, PERIOD_CHECKS.length, FILE_GATES.length, MARK_GATES.length, OUTSIDE_SOURCES.length, DUTY_RULES.length, SALDO_PLACERS.length], [0, 0, 0, 1, 0, 0, 0]);
  assert.deepEqual([acrossAnswers(), withAcrossInputs({}), statementAnswers()], [[], {}, ['supply_day', 'reversal_day']]);
  const w = world();
  const sale = w.sale('2026-02-10', 100000);
  assert.deepEqual(countedElsewhere(w, '2026-01-01', '2026-03-31'), { takes: [], leaves: [] });
  assert.deepEqual(countedIn(w, 'e', '2026-01-01', '2026-03-31'), { sql: '(e.date >= ? AND e.date <= ?)', params: ['2026-01-01', '2026-03-31'] });
  assert.equal(countingDayOf(w, { entry_id: sale, date: '2026-02-10' }), '2026-02-10');
  assert.equal(returnOutsideDuty(w, '2026-01-01', '2026-03-31'), undefined);
  assert.deepEqual(listedPeriod(w, '2026-Q1'), { ...Q1, months: ['2026-01', '2026-02', '2026-03'], keys: {} });
  assert.equal(listedPeriod(w, '2026-Q5'), null);
  assert.equal(saldoPlaces(w, [], {}).places.size, 0);
  const checks = must(w.call('vat_period_checks', Q1));
  assert.deepEqual([checks.acrossChange, checks.checks], [[], []]);
  assert.equal('outsideTotals' in must(w.call('vat_return', Q1)), false);
});

test('no later build opens the return: it names the seams, and no date of an entry judges a line', () => {
  const engine = src('abrechnung.ts');
  for (const seam of ['countedIn(', 'countingDayOf(', 'returnOutsideDuty(', 'linesOutsideTotals(', 'openLinesRefusal(', 'generationOfPeriod(', 'saldoPlaces(', 'compareWithLedger(', 'listedPeriod(', 'listedYear(', 'MARK_GATES']) assert.ok(engine.includes(seam), seam);
  assert.equal(/e\.date >= \?|labelSpan\(|wayOf\(r\.row\.date\)/.test(engine), false);
  assert.equal(/e\.date >= \?|line\.date\b/.test(src('reversalDay.ts').replace(/countingDayOf\(ctx, line\)/g, '')), false);
  assert.equal(/[^.]\bdate >= \?/.test(src('reductionsLine.ts')), false);
  // One file per story, one per row: a file that is in no list does nothing.
  assert.deepEqual([readdirSync(new URL('../../../src/core/vat/across', import.meta.url)), readdirSync(new URL('../../../src/core/vat/checks', import.meta.url))], [['frame.ts'], ['rows.ts']]);
});

test('an open line across a change stops the return, the export and the mark with one answer, and stands on the list once', () => {
  const w = world();
  uid(w);
  const sale = w.sale('2026-02-10', 100000);
  const information = w.sale('2026-03-10', 50000);
  const story = { id: 'x', lines: () => [line(w, information, { open: false, bookingDay: '2026-03-10', countingDay: '2026-03-10' }), line(w, sale), line(w, sale)] };
  filled(ACROSS_STORIES, story, () => {
    const refused = w.call('vat_return', Q1);
    assert.equal(refused.error, 'lines_across_change_open');
    assert.deepEqual([refused.lines.map((l) => l.entryId), refused.information.map((l) => l.entryId)], [[sale], [information]]);
    for (const other of [w.call('vat_period_checks', Q1), export_(w, Q1), w.call('vat_mark_filed', { period: '2026-Q1', idempotencyKey: 'm' })]) {
      assert.deepEqual([other.error, other.lines.length], ['lines_across_change_open', 1]);
    }
    assert.equal(w.call('vat_mark_filed', { period: '2026-Q1', idempotencyKey: 'a' }, 'agent').error, 'lines_across_change_open', 'refused before a Vorschlag exists');
    assert.equal(w.store.db.prepare('SELECT COUNT(*) AS n FROM period_lock').get().n, 0);
    assert.deepEqual(linesAcrossChange(w.deps(), '2026-01-01', '2026-03-31').map((l) => l.entryId), [sale, information]);
  });
  // Answered, or with one figure under every answer: information, and the return stands.
  filled(ACROSS_STORIES, { id: 'x', lines: () => [line(w, sale, { open: false })] }, () => {
    assert.equal(must(w.call('vat_return', Q1)).totalTaxDueMinor, 12150);
    assert.deepEqual(must(w.call('vat_period_checks', Q1)).acrossChange.map((l) => l.entryId), [sale]);
  });
});

test('a filed period is never refused for an open line, and its mark replays', () => {
  const w = world();
  const sale = w.sale('2026-02-10', 100000);
  w.file('2026-Q1');
  filled(ACROSS_STORIES, { id: 'x', lines: () => [line(w, sale)] }, () => {
    const r = must(w.call('vat_return', Q1));
    assert.deepEqual([r.basis, r.totalTaxDueMinor, r.computed.ok], ['kept', 8100, true]);
    must(w.call('vat_mark_filed', { period: '2026-Q1', idempotencyKey: 'again' }));
    assert.equal(must(w.call('vat_period_checks', Q1)).acrossChange.length, 1);
  });
});

test('the order of the refusals under a flat rate: approval, form change, then the open lines, then the rate eras and the split', () => {
  const w = world({ method: 'saldo' });
  const sale = w.book('2026-02-10', [['1000', 108100], ['3200', -100000, 'UST81'], ['2200', -8100]]);
  const story = { id: 'x', lines: () => [line(w, sale)] };
  filled(ACROSS_STORIES, story, () => {
    assert.equal(w.call('vat_return', H1).error, 'lines_across_change_open');
    assert.equal(w.call('vat_return', { periodStart: '2024-07-01', periodEnd: '2025-06-30' }).error, 'saldo_period_straddles_form_change');
    // Turnover of another rate era waits behind the open line.
    must(w.call('post_entry', { date: '2026-04-01', description: 'x', source: 'manual', idempotencyKey: 'old', lines: [{ account: w.acc('1000'), debit: 107700 }, { account: w.acc('3200'), credit: 100000, taxCode: 'UST81', supplyDate: '2023-12-01' }, { account: w.acc('2200'), credit: 7700 }] }));
    assert.equal(w.call('vat_return', H1).error, 'lines_across_change_open');
  });
  assert.equal(w.call('vat_return', H1).error, 'saldo_turnover_spans_rate_eras');
});

test('a statement: a story takes its own line, every other goes the old way, and an unknown answer is refused', () => {
  const w = world();
  const sale = w.sale('2026-02-10', 100000);
  const call = (more) => w.call('state_reversal_method', { entryId: sale, answer: 'reversal_day', idempotencyKey: 'k', ...more });
  assert.equal(call().error, 'nothing_to_state');
  assert.deepEqual([call({ answer: 'as_charged' }).error, call({ answer: 'as_charged' }).expected], ['invalid_input', 'supply_day | reversal_day']);
  const seen = [];
  filled(ACROSS_STORIES, { id: 'x', lines: () => [], answers: ['as_charged'], inputs: { way: { type: 'string' } }, state: (_ctx, input) => (seen.push(input.answer), input.entryId === sale ? ok({ mine: true }) : undefined) }, () => {
    assert.equal(call({ answer: 'as_charged' }).mine, true);
    assert.equal(call({ entryId: 'other' }).error, 'not_found');
    assert.deepEqual([statementAnswers(), withAcrossInputs({})], [['supply_day', 'reversal_day', 'as_charged'], { way: { type: 'string' } }]);
  });
  assert.deepEqual(seen, ['as_charged', 'reversal_day']);
  assert.deepEqual(getAction('state_reversal_method').inputSchema.properties.answer.enum, statementAnswers());
});

test('a line outside the totals leaves every Ziffer and the ledger side, so the period still ties', () => {
  const w = world();
  w.sale('2026-02-10', 100000);
  const out = w.sale('2026-02-20', 40000);
  const bought = w.buy('2026-02-21', 20000);
  const before = must(w.call('vat_return', Q1));
  assert.deepEqual([before.totalTaxDueMinor, before.totalInputTaxMinor], [11340, 1620]);
  const source = () => new Map([[lineOf(w, out), { block: 'declared_outside', facts: { way: 'letter', block: 'never' } }], [lineOf(w, bought), { block: 'off_form' }]]);
  filled(OUTSIDE_SOURCES, source, () => {
    const r = must(w.call('vat_return', Q1));
    assert.deepEqual([figure(r, '200').baseMinor, figure(r, '299').baseMinor, figure(r, '303').baseMinor, figure(r, '400'), r.totalTaxDueMinor, r.totalInputTaxMinor, r.payableMinor], [100000, 100000, 100000, undefined, 8100, 0, 8100]);
    assert.deepEqual([r.reconciled, r.reconciliation.outputVatBookedMinor, r.reconciliation.driftMinor, r.inputTaxCheck.kind, r.inputTaxCheck.bookedMinor, r.bridge.kind], [true, 8100, 0, 'match', 0, 'match']);
    assert.deepEqual(r.outsideTotals.map((l) => [l.entryId, l.block, l.way, l.baseMinor, l.outputTaxMinor, l.inputTaxMinor]), [[out, 'declared_outside', 'letter', 40000, 3240, 0], [bought, 'off_form', undefined, 20000, 0, 1620]]);
    const checks = must(w.call('vat_period_checks', { ...Q1, code: '303' }));
    assert.deepEqual([checks.difference, checks.inputDifference, checks.drill.total], [null, null, 1]);
  });
  assert.deepEqual(must(w.call('vat_return', Q1)).lines, before.lines);
});

test('a line outside the totals of a Saldo return is taxed nowhere', () => {
  const w = world({ method: 'saldo' });
  w.book('2026-02-10', [['1000', 108100], ['3200', -100000, 'UST81'], ['2200', -8100]]);
  const out = w.book('2026-02-20', [['1000', 54050], ['3200', -50000, 'UST81'], ['2200', -4050]]);
  assert.equal(must(w.call('vat_return', H1)).totalTaxDueMinor, 10053); // 1621.50 at 6.2 %
  filled(OUTSIDE_SOURCES, () => new Map([[lineOf(w, out), { block: 'declared_outside' }]]), () => {
    const r = must(w.call('vat_return', H1));
    assert.deepEqual([figure(r, '200').baseMinor, figure(r, '323').baseMinor, r.totalTaxDueMinor], [108100, 108100, 6702]);
  });
});

test('a gate stops the file and the mark, sees the call, and does not ask about a filed period', () => {
  const w = world();
  uid(w);
  w.sale('2026-02-10', 100000);
  const gate = (_ctx, span, input) => (input.typeOfSubmission === 2 || input.reductionsLine === 'own_line' ? undefined : err('off_form', { ...span }));
  filled(FILE_GATES, gate, () => {
    assert.deepEqual([export_(w, Q1).error, export_(w, Q1).periodEnd, typeof export_(w, Q1).nextStep], ['off_form', '2026-03-31', 'string']);
    must(export_(w, { ...Q1, typeOfSubmission: 2 }));
  });
  must(export_(w, Q1));
  filled(MARK_GATES, gate, () => {
    const refused = w.call('vat_mark_filed', { period: '2026-Q1', idempotencyKey: 'm' });
    assert.deepEqual([refused.error, refused.periodStart, refused.periodEnd], ['off_form', '2026-01-01', '2026-03-31']);
    assert.equal(w.store.db.prepare('SELECT COUNT(*) AS n FROM period_lock').get().n, 0);
    must(w.call('vat_mark_filed', { period: '2026-Q1', reductionsLine: 'own_line', idempotencyKey: 'm2' }));
    must(w.call('vat_mark_filed', { period: '2026-Q1', idempotencyKey: 'm3' }));
  });
});

test('a row of the checks gets the return of today and the form that stands', () => {
  const w = world();
  w.sale('2026-02-10', 100000);
  const row = (_ctx, i) => (i.computed.empty ? null : { id: 'x', due: i.form.totalTaxDueMinor, own: Object.keys(i.computed.reconciliation).includes('driftByEntry'), text: i.textFor('none', 'Text') });
  filled(PERIOD_CHECKS, row, () => {
    assert.deepEqual(must(w.call('vat_period_checks', Q1)).checks, [{ id: 'x', due: 8100, own: true, text: 'Text' }]);
    assert.deepEqual(must(w.call('vat_period_checks', { periodStart: '2026-04-01', periodEnd: '2026-06-30' })).checks, []);
  });
});

test('one round over every share, the rest to the largest parts, and one share rounds half away from zero', () => {
  const tax = (...shares) => saldoTaxOf(shares.map(([gross, rateBp]) => ({ code: '323', gross, rateBp })));
  assert.deepEqual([tax([108100, 620]), tax([-108100, 620]), tax([25, 200]), tax([-25, 200]), tax([0, 620]), tax()], [[6702], [-6702], [1], [-1], [0], []]);
  // The book of the comment: 6.2 % on 1'081.00 and 3.7 % on 1'081.17, one round.
  const two = tax([108100, 620], [108117, 370]);
  assert.equal(two[0] + two[1], Math.round((108100 * 620 + 108117 * 370) / 10000));
  assert.deepEqual(tax([1, 5000], [1, 5000]), [1, 0], 'the earlier share takes the tie');
  assert.deepEqual(tax([1, 4000], [1, 6000]), [0, 1]);
});

test('a Saldo line with a place of its own: its Ziffer, its rate, its row of the split, and one rounding with the rest', () => {
  const w = world({ method: 'saldo', created: '2024-01-05T08:00:00.000Z' });
  must(w.call('vat_configure', { method: 'saldo', timing: 'soll', registered: true, idempotencyKey: 'two', methodCorrection: undefined, saldoCorrection: true, saldoRates: [{ rateBp: 620 }, { rateBp: 370 }], saldoActivities: [{ activityId: 'rep', name: 'Reparatur', rateBp: 620, accounts: ['3200'] }, { activityId: 'verk', name: 'Verkauf', rateBp: 370, accounts: ['3400'] }] }));
  const S1 = { periodStart: '2024-01-01', periodEnd: '2024-06-30' };
  const sold = (day, account, net) => w.book(day, [['1000', net + Math.round(net * 0.081)], [account, -net, 'UST81'], ['2200', -Math.round(net * 0.081)]]);
  sold('2024-02-10', '3200', 100000);
  sold('2024-02-11', '3400', 100000);
  const old = sold('2024-02-12', '3200', 50000);
  const before = must(w.call('vat_return', S1));
  assert.deepEqual([figure(before, '323').baseMinor, figure(before, '333').baseMinor, before.totalTaxDueMinor], [162150, 108100, 14053]); // 10053.3 + 3999.7
  const activity = { activityId: 'rep', name: 'Reparatur', activityCode: null, position: 1 };
  const placer = (places) => (_ctx, taxable, period) => {
    assert.deepEqual([taxable.length, period.regime, period.basis, period.generation.rates.length], [3, 'per_position', null, 2]);
    return places;
  };
  filled(SALDO_PLACERS, placer({ places: new Map([[lineOf(w, old), { code: '322', rateBp: 590, activity }]]) }), () => {
    const r = must(w.call('vat_return', S1));
    // 1081.00 at 6.2 % is 67.022, 1081.00 at 3.7 % is 39.997, 540.50 at 5.9 % is 31.8895: 138.9085, rounded once.
    assert.deepEqual(['322', '323', '333'].map((c) => [figure(r, c).baseMinor, figure(r, c).taxMinor, figure(r, c).rateBp]), [[54050, 3189, 590], [108100, 6702, 620], [108100, 4000, 370]]);
    assert.deepEqual([r.totalTaxDueMinor, figure(r, '299').baseMinor], [13891, 270250]);
    assert.deepEqual(r.saldoActivities.map((a) => [a.activityId, a.formLine, a.rateBp, a.baseMinor]), [['rep', '323', 620, 108100], ['verk', '333', 370, 108100], ['rep', '322', 590, 54050]]);
    const drill = must(w.call('vat_bookings_export', { ...S1, format: 'csv' }));
    assert.equal(drill.ok, true);
  });
  filled(SALDO_PLACERS, placer({ places: new Map(), refusal: err('saldo_form_line_missing', { two: true }) }), () => assert.equal(w.call('vat_return', S1).two, true));
});

test('the duty window: a booking of another day counts where a rule puts it, on the form, on the ledger side and in the list', () => {
  const w = world({ created: '2025-01-05T08:00:00.000Z' });
  w.sale('2026-02-10', 100000);
  const late = w.sale('2026-04-20', 40000);
  const Q2 = { periodStart: '2026-04-01', periodEnd: '2026-06-30' };
  const rule = {
    id: 'end-31-03',
    countingDay: (_ctx, e) => (e.entry_id === late ? '2026-03-31' : undefined),
    countedElsewhere: (_ctx, start, end) => (start <= '2026-03-31' && end >= '2026-03-31' && end < '2026-04-20' ? { takes: [late], leaves: [] } : start > '2026-03-31' && start <= '2026-04-20' ? { takes: [], leaves: [late] } : undefined),
    listed: (_ctx, label, c) => (label === '2026-Q1' ? { ...c, periodEnd: '2026-02-15', months: ['2026-01', '2026-02'], keys: { lateLines: 1 } } : undefined),
    year: (_ctx, year, c) => (year === '2026' ? { ...c, periods: c.periods.slice(0, 1), labels: c.labels.slice(0, 1) } : undefined),
  };
  filled(DUTY_RULES, rule, () => {
    const [q1, q2] = [must(w.call('vat_return', Q1)), must(w.call('vat_return', Q2))];
    assert.deepEqual([figure(q1, '303').baseMinor, q1.totalTaxDueMinor, q1.reconciled, q1.reconciliation.outputVatBookedMinor], [140000, 11340, true, 11340]);
    assert.deepEqual([figure(q2, '303'), q2.totalTaxDueMinor, q2.reconciled, q2.empty], [undefined, 0, true, true]);
    const [listed, ...more] = must(w.call('vat_periods', { year: '2026' })).periods;
    assert.deepEqual([listed.label, listed.periodEnd, listed.months, listed.lateLines, more.length], ['2026-Q1', '2026-02-15', ['2026-01', '2026-02'], 1, 0]);
    assert.equal(w.call('vat_mark_filed', { period: '2026-Q2', idempotencyKey: 'q2' }).error, 'not_a_filing_period');
    const marked = must(w.call('vat_mark_filed', { period: '2026-Q1', idempotencyKey: 'q1' }));
    assert.deepEqual(marked.months, ['2026-01', '2026-02'], 'the mark seals the months of the listed period');
  });
});

test('the duty window: the reductions, the way of their month and the period of a statement follow the counting day', () => {
  const w = world({ created: '2025-01-05T08:00:00.000Z' });
  must(w.call('settings_set', { key: 'vat.reductions_line', value: 'own_line', idempotencyKey: 'own' }));
  must(w.call('settings_set', { key: 'invoices.issue_without_payment_part', value: 'allow', idempotencyKey: 'pp' }));
  const contactId = must(w.call('create_contact', { partyRole: 'customer', name: 'Muster AG', idempotencyKey: 'c' })).contact.id;
  const issued = (id, key) => must(w.call('transition_document', { documentId: id, to: 'issued', idempotencyKey: key })).document.id;
  w.now = '2026-02-10T08:00:00.000Z';
  const invoice = issued(must(w.call('create_document', { type: 'invoice', contactId, lines: [{ description: 'Arbeit', unitPriceMinor: 100000, taxCode: 'UST81' }], idempotencyKey: 'i' })).document.id, 'ii');
  w.now = '2026-04-15T08:00:00.000Z';
  const note = issued(must(w.call('create_credit_note', { fromInvoiceId: invoice, mode: 'full', idempotencyKey: 'n' })).document.id, 'ni');
  w.now = '2026-12-01T08:00:00.000Z';
  const entry = w.store.db.prepare('SELECT posted_entry_id AS id FROM document WHERE id = ?').get(note);
  const rule = {
    id: 'end',
    countingDay: (_ctx, e) => (e.entry_id === entry.id ? '2026-03-31' : undefined),
    countedElsewhere: (_ctx, start, end) => (end === '2026-03-31' ? { takes: [entry.id], leaves: [] } : undefined),
  };
  assert.equal(figure(must(w.call('vat_return', Q1)), '235'), undefined);
  filled(DUTY_RULES, rule, () => {
    const r = must(w.call('vat_return', Q1));
    assert.deepEqual([figure(r, '200').baseMinor, figure(r, '235').baseMinor, r.totalTaxDueMinor], [100000, 100000, 0]);
    assert.equal(must(w.call('vat_period_checks', Q1)).reductions.baseMinor, 100000);
  });
});

test('the duty window: the period that counts a reversal decides whether a statement comes too late', () => {
  const w = world({ created: '2025-01-05T08:00:00.000Z' });
  const sale = must(w.call('post_entry', { date: '2025-12-20', description: 'x', source: 'manual', idempotencyKey: 's', lines: [{ account: w.acc('1000'), debit: 108100 }, { account: w.acc('3200'), credit: 100000, taxCode: 'UST81', supplyDate: '2025-12-20' }, { account: w.acc('2200'), credit: 8100 }] })).entryId;
  must(w.call('vat_configure', { method: 'saldo', timing: 'soll', registered: true, saldoRates: [{ rateBp: 620 }], methodChange: { validFrom: '2026-01-01' }, idempotencyKey: 'to' }));
  const undone = w.storno(sale, '2026-07-10');
  w.file('2026-H1');
  const say = (key) => w.call('state_reversal_method', { entryId: undone, answer: 'reversal_day', idempotencyKey: key });
  filled(DUTY_RULES, { id: 'end-30-06', countingDay: (_ctx, e) => (e.entry_id === undone ? '2026-06-30' : undefined), countedElsewhere: (_ctx, start, end) => (start <= '2026-06-30' && end === '2026-06-30' ? { takes: [undone], leaves: [] } : undefined) }, () => {
    assert.deepEqual([say('a').error, say('a').period], ['period_filed', '2026-06']);
  });
  must(say('b'));
});
