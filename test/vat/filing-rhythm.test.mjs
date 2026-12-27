/**
 * A07 US-A07.18 (`vat-freq`): how often a book files its VAT return. Driven through the registry, invented figures only. What must
 * hold: a book without a record files as its method says; every day of a year lies in exactly one filing period, whatever is
 * recorded; nothing changes from a day on which a period was filed or settled; the record is append-only and each company's own.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';
import { fixedClock } from '../../dist/core/clock.js';
import { readyReturnOn } from '../../dist/core/ledger/readyReturn.js';

let n = 0;
const key = () => `rhythm-${(n += 1)}`;

function book({ method = 'effektiv', at = '2026-01-15T09:00:00.000Z', deps = freshDeps() } = {}) {
  deps.actor = 'studio';
  deps.clock = fixedClock(at);
  const { workspaceId, accId } = mintWorkspace(deps, 'Rhythmus AG', key());
  const run = (name, input = {}) => getAction(name).run(deps, { workspaceId, idempotencyKey: key(), ...input });
  const must = (name, input) => {
    const r = run(name, input);
    assert.equal(r.ok, true, `${name}: ${JSON.stringify(r)}`);
    return r;
  };
  must('vat_seed_defaults');
  must('update_company_profile', { name: 'Rhythmus AG', uid: 'CHE-116.281.271' });
  must('vat_configure', { method, timing: 'soll', registered: true, ...(method === 'saldo' ? { saldoRates: [{ rateBp: 620 }] } : {}) });
  const set = (rhythm, validFrom, more = {}) => run('vat_filing_rhythm_set', { rhythm, validFrom, ...more });
  const labels = (year) => must('vat_periods', { year }).periods.map((p) => p.label);
  const sale = (date, net = 100000) =>
    must('post_entry', { date, source: 'manual', lines: [{ account: accId('1100'), debit: net + (net * 81) / 1000 }, { account: accId('3200'), credit: net, taxCode: 'UST81' }, { account: accId('2200'), credit: (net * 81) / 1000 }] });
  const day = (iso) => (deps.clock = fixedClock(`${iso}T09:00:00.000Z`));
  const rows = () => deps.store.db.prepare('SELECT COUNT(*) AS c FROM vat_filing_rhythm').get().c;
  return { deps, workspaceId, accId, run, must, set, labels, sale, day, rows };
}
const Q = (y) => [1, 2, 3, 4].map((q) => `${y}-Q${q}`);
const M = (y, from = 1, to = 12) => Array.from({ length: to - from + 1 }, (_, i) => `${y}-M${String(from + i).padStart(2, '0')}`);

test('US-A07.18: without a record a book files as its method says, and vat_config says so', () => {
  assert.deepEqual(book().labels('2026'), Q('2026'));
  const saldo = book({ method: 'saldo' });
  assert.deepEqual(saldo.labels('2026'), ['2026-H1', '2026-H2']);
  const { filingRhythm, comingFilingRhythms } = saldo.must('vat_config').config;
  assert.deepEqual({ filingRhythm, comingFilingRhythms }, { filingRhythm: { rhythm: 'statutory', validFrom: null }, comingFilingRhythms: [] });
});

test('US-A07.18: monthly from a quarter on, annual from 1 January on, and back', () => {
  const b = book();
  assert.deepEqual(b.must('vat_filing_rhythm_set', { rhythm: 'monthly', validFrom: '2026-07-01' }), { ok: true, rhythm: 'monthly', validFrom: '2026-07-01', changed: true, dropped: [], undo: { rhythm: 'statutory', validFrom: '2026-07-01' } });
  assert.deepEqual(b.labels('2026'), ['2026-Q1', '2026-Q2', ...M('2026', 7)]);
  assert.deepEqual(b.labels('2025'), Q('2025'));
  assert.deepEqual(b.labels('2027'), M('2027'));
  const next = b.must('vat_config').config;
  assert.deepEqual([next.filingRhythm.rhythm, next.comingFilingRhythms], ['statutory', [{ validFrom: '2026-07-01', rhythm: 'monthly' }]]);
  b.must('vat_filing_rhythm_set', { rhythm: 'annual', validFrom: '2027-01-01' });
  assert.deepEqual(b.labels('2027'), ['2027-Y']);
  b.must('vat_filing_rhythm_set', { rhythm: 'statutory', validFrom: '2030-01-01' });
  assert.deepEqual(b.labels('2029'), ['2029-Y']);
  assert.deepEqual(b.labels('2030'), Q('2030'));
  // A record holds until the next change: the year of 2027 stays.
  assert.deepEqual(b.must('vat_filing_rhythm_set', { rhythm: 'statutory', validFrom: '2026-07-01' }).dropped, [{ validFrom: '2026-07-01', rhythm: 'monthly' }]);
  assert.deepEqual([b.labels('2026'), b.labels('2027'), b.labels('2030')], [Q('2026'), ['2027-Y'], Q('2030')]);
});

test('US-A07.18: a recorded change moves to another day in one act, later or earlier, and back (design judge M1)', () => {
  const b = book();
  b.must('vat_filing_rhythm_set', { rhythm: 'monthly', validFrom: '2027-01-01' });
  // Without its name the old day stays: it is monthly on the new day already.
  assert.equal(b.must('vat_filing_rhythm_set', { rhythm: 'monthly', validFrom: '2027-04-01' }).changed, false);
  const idempotencyKey = key();
  for (let i = 0; i < 2; i += 1) assert.equal(b.must('vat_filing_rhythm_set', { rhythm: 'monthly', validFrom: '2027-04-01', replaces: '2027-01-01', idempotencyKey }).changed, true);
  assert.equal(b.rows(), 3);
  assert.deepEqual(b.labels('2027'), ['2027-Q1', ...M('2027', 4)]);
  assert.deepEqual(b.must('vat_config').config.comingFilingRhythms, [{ validFrom: '2027-04-01', rhythm: 'monthly' }]);
  assert.equal(b.set('monthly', '2027-07-01', { replaces: '2027-01-01' }).error, 'not_found', 'nothing changes on that day any more');
  b.must('vat_filing_rhythm_set', { rhythm: 'monthly', validFrom: '2026-10-01', replaces: '2027-04-01' });
  assert.deepEqual([b.labels('2026'), b.labels('2027')], [['2026-Q1', '2026-Q2', '2026-Q3', ...M('2026', 10)], M('2027')]);
  // Another rhythm on the same day, and the change called off.
  b.must('vat_filing_rhythm_set', { rhythm: 'annual', validFrom: '2027-01-01', replaces: '2026-10-01' });
  assert.deepEqual([b.labels('2026'), b.labels('2027')], [Q('2026'), ['2027-Y']]);
  b.must('vat_filing_rhythm_set', { rhythm: 'statutory', validFrom: '2027-01-01', replaces: '2027-01-01' });
  assert.deepEqual([b.labels('2027'), b.must('vat_config').config.comingFilingRhythms], [Q('2027'), []]);
});

test('US-A07.18: the changes after it stay, and what goes with a change is said (critic M2)', () => {
  const b = book();
  const coming = () => b.must('vat_config').config.comingFilingRhythms.map((r) => `${r.validFrom} ${r.rhythm}`);
  b.must('vat_filing_rhythm_set', { rhythm: 'monthly', validFrom: '2026-07-01' });
  b.must('vat_filing_rhythm_set', { rhythm: 'annual', validFrom: '2027-01-01' });
  assert.deepEqual(coming(), ['2026-07-01 monthly', '2027-01-01 annual']);
  b.must('vat_filing_rhythm_set', { rhythm: 'statutory', validFrom: '2026-07-01', replaces: '2026-07-01' });
  assert.deepEqual([coming(), b.labels('2026'), b.labels('2027')], [['2027-01-01 annual'], Q('2026'), ['2027-Y']]);
  b.must('vat_filing_rhythm_set', { rhythm: 'monthly', validFrom: '2026-07-01' });
  assert.deepEqual(coming(), ['2026-07-01 monthly', '2027-01-01 annual']);
  // Behind a year only 1 January is open, and nothing is lost on the way there. What does go is named: a change that says
  // nothing new, one that would cut a year, and the one recorded for the same day.
  assert.equal(b.set('monthly', '2027-04-01', { replaces: '2026-07-01' }).reason, 'cuts_annual_period');
  assert.deepEqual(coming(), ['2026-07-01 monthly', '2027-01-01 annual']);
  b.must('vat_filing_rhythm_set', { rhythm: 'statutory', validFrom: '2027-01-01', replaces: '2027-01-01' });
  b.must('vat_filing_rhythm_set', { rhythm: 'monthly', validFrom: '2027-04-01' });
  const same = b.must('vat_filing_rhythm_set', { rhythm: 'annual', validFrom: '2027-01-01' });
  assert.deepEqual([same.dropped, coming()], [[{ validFrom: '2027-01-01', rhythm: 'statutory' }, { validFrom: '2027-04-01', rhythm: 'monthly' }], ['2026-07-01 monthly', '2027-01-01 annual']]);
  assert.equal(same.undo, null, 'one act does not bring both back');
  assert.deepEqual(b.must('vat_filing_rhythm_set', { rhythm: 'annual', validFrom: '2026-01-01' }).dropped.map((r) => r.validFrom), ['2026-07-01', '2027-01-01']);
  assert.deepEqual([b.labels('2026'), b.labels('2028')], [['2026-Y'], ['2028-Y']]);
});

test('US-A07.18: `undo` restores every period, on any plan and any day, also with filed periods and under Saldo (critic, round 2)', () => {
  let seed = 11;
  const pick = (list) => list[(seed = (seed * 48271) % 2147483647) % list.length];
  const years = ['2025', '2026', '2027', '2028', '2029'];
  let undone = 0;
  let none = 0;
  for (let round = 0; round < 24; round += 1) {
    const b = book({ method: round % 4 === 3 ? 'saldo' : 'effektiv', at: `${pick(['2025-08-20', '2026-05-20', '2026-11-03', '2027-02-03'])}T09:00:00.000Z` });
    if (round % 3 === 0) b.run('vat_mark_filed', { period: b.labels('2025')[0] });
    for (let i = 0; i < 14; i += 1) {
      const { comingFilingRhythms: [next], filingRhythmStarts: starts } = b.must('vat_config').config;
      const before = years.map(b.labels);
      const rhythm = pick(['statutory', 'monthly', 'annual']);
      const offered = starts[rhythm].length > 0 && i % 2 === 0;
      const day = offered ? pick(starts[rhythm]) : `${pick(['2025', '2026', '2027', '2028'])}-${pick(['01', '01', '04', '07', '10'])}-01`;
      const r = b.set(rhythm, day, next === undefined ? {} : { replaces: next.validFrom });
      if (offered) assert.equal(r.ok, true, `an offered day is taken: ${rhythm} ${day} ${JSON.stringify(r)}`);
      if (!r.ok || !r.changed) {
        assert.deepEqual(years.map(b.labels), before);
        assert.ok(!r.ok || r.undo === null);
      } else if (r.undo === null) none += 1;
      else {
        b.must('vat_filing_rhythm_set', r.undo);
        assert.deepEqual(years.map(b.labels), before, JSON.stringify({ rhythm, day, next, undo: r.undo }));
        undone += 1;
        b.set(rhythm, day, next === undefined ? {} : { replaces: next.validFrom });
      }
    }
  }
  assert.ok(undone > 60 && none < undone / 4, `${undone} undone, ${none} without a way back`);
});

test('US-A07.18: the two plans of the critic: a grant of today and a next change on one day', () => {
  const b = book({ at: '2026-05-20T09:00:00.000Z' });
  b.must('vat_filing_rhythm_set', { rhythm: 'monthly', validFrom: '2026-01-01' });
  b.must('vat_filing_rhythm_set', { rhythm: 'annual', validFrom: '2027-01-01' });
  const year = b.must('vat_filing_rhythm_set', { rhythm: 'annual', validFrom: '2026-01-01', replaces: '2027-01-01' });
  assert.deepEqual([year.dropped, year.undo], [[{ validFrom: '2026-01-01', rhythm: 'monthly' }], null]);
  const c = book({ at: '2026-05-20T09:00:00.000Z' });
  c.must('vat_filing_rhythm_set', { rhythm: 'monthly', validFrom: '2026-04-01' });
  c.must('vat_filing_rhythm_set', { rhythm: 'annual', validFrom: '2027-01-01' });
  const off = c.must('vat_filing_rhythm_set', { rhythm: 'statutory', validFrom: '2026-04-01' });
  assert.deepEqual([off.dropped, off.undo], [[{ validFrom: '2026-04-01', rhythm: 'monthly' }], { rhythm: 'monthly', validFrom: '2026-04-01' }]);
  assert.deepEqual([c.labels('2026'), c.labels('2027')], [Q('2026'), ['2027-Y']]);
});

test('US-A07.18: Saldo files its year in one or in halves, never in months', () => {
  const b = book({ method: 'saldo' });
  assert.equal(b.set('monthly', '2026-07-01').error, 'rhythm_not_for_method');
  b.must('vat_filing_rhythm_set', { rhythm: 'annual', validFrom: '2026-01-01' });
  assert.deepEqual(b.labels('2026'), ['2026-Y']);
});

test('US-A07.18: a day that would cut a period is refused, and nothing is written', () => {
  const b = book();
  const reason = (rhythm, day) => {
    const r = b.set(rhythm, day);
    return [r.error, r.reason ?? r.expected];
  };
  assert.deepEqual(reason('monthly', '2026-05-01'), ['invalid_input', 'quarter_start']);
  assert.deepEqual(reason('monthly', '2026-07-02'), ['invalid_input', 'quarter_start']);
  assert.deepEqual(reason('annual', '2026-07-01'), ['invalid_input', 'year_start']);
  assert.deepEqual(reason('annual', '2024-01-01'), ['invalid_input', 'before_2025']);
  assert.deepEqual(reason('monthly', '2026-02-30'), ['invalid_input', 'YYYY-MM-DD']);
  assert.equal(b.set('weekly', '2026-07-01').error, 'invalid_input');
  assert.equal(b.rows(), 0);
  b.must('vat_filing_rhythm_set', { rhythm: 'annual', validFrom: '2026-01-01' });
  assert.deepEqual(reason('statutory', '2026-07-01'), ['invalid_input', 'cuts_annual_period']);
  assert.equal(b.rows(), 1);
  const none = book();
  none.must('vat_configure', { method: 'none', timing: 'soll', registered: false });
  assert.equal(none.set('annual', '2026-01-01').error, 'needs_vat_config');
});

test('US-A07.18: the periods of a year always cover each of its days once, whatever is recorded', () => {
  let seed = 7;
  const pick = (list) => list[(seed = (seed * 48271) % 2147483647) % list.length];
  for (let round = 0; round < 25; round += 1) {
    const b = book({ method: round % 5 === 4 ? 'saldo' : 'effektiv' });
    for (let i = 0; i < 6; i += 1) {
      const day = () => `${pick(['2025', '2026', '2027', '2028'])}-${pick(['01', '01', '04', '07', '10'])}-01`;
      const [next] = b.must('vat_config').config.comingFilingRhythms;
      b.set(pick(['statutory', 'monthly', 'annual']), day(), next !== undefined && i % 2 === 1 ? { replaces: next.validFrom } : {});
    }
    for (const year of ['2025', '2026', '2027', '2028']) {
      let next = `${year}-01-01`;
      for (const p of b.must('vat_periods', { year }).periods) {
        assert.equal(p.periodStart, next, `${year}: ${b.labels(year)}`);
        const d = new Date(`${p.periodEnd}T00:00:00Z`);
        d.setUTCDate(d.getUTCDate() + 1);
        next = d.toISOString().slice(0, 10);
      }
      assert.equal(next, `${Number(year) + 1}-01-01`);
    }
  }
});

test('US-A07.18: the months add up to the quarters and the year, Ziffer by Ziffer', () => {
  const b = book();
  for (const [day, net] of [['2026-01-31', 100000], ['2026-02-01', 250000], ['2026-03-31', 70000], ['2026-08-15', 33000], ['2026-12-31', 41000]]) b.sale(day, net);
  const sums = () => {
    const out = {};
    for (const p of b.must('vat_periods', { year: '2026' }).periods) for (const l of b.must('vat_return', { periodStart: p.periodStart, periodEnd: p.periodEnd }).lines) out[l.code] = (out[l.code] ?? 0) + l.baseMinor + l.taxMinor;
    return out;
  };
  const quarters = sums();
  b.must('vat_filing_rhythm_set', { rhythm: 'monthly', validFrom: '2026-01-01' });
  assert.deepEqual(sums(), quarters);
  b.must('vat_filing_rhythm_set', { rhythm: 'annual', validFrom: '2026-01-01' });
  assert.deepEqual(sums(), quarters);
});

test('US-A07.18: a month and a year are filed, due, exported and settled like a quarter', () => {
  const b = book({ at: '2026-03-10T09:00:00.000Z' });
  b.must('vat_filing_rhythm_set', { rhythm: 'monthly', validFrom: '2026-01-01' });
  b.sale('2026-01-20');
  const jan = b.must('vat_periods', { year: '2026' }).periods[0];
  assert.deepEqual([jan.label, jan.periodEnd, jan.statutoryDueDate, jan.recordId.endsWith('2026-M01')], ['2026-M01', '2026-01-31', '2026-03-31', true]);
  assert.match(b.must('vat_export_ech0217', { periodStart: jan.periodStart, periodEnd: jan.periodEnd }).xml, /<eCH-0217:reportingPeriodTill>2026-01-31</);
  assert.equal(b.run('vat_mark_filed', { period: '2026-Q1' }).error, 'not_a_filing_period');
  assert.equal(b.run('vat_mark_filed', { period: '2026-M03' }).error, 'period_not_ended');
  b.must('vat_due_extend', { period: '2026-M02', extendedUntil: '2026-06-30' });
  b.must('vat_mark_filed', { period: '2026-M01' });
  assert.deepEqual(b.must('vat_periods', { year: '2026' }).periods.slice(0, 2).map((p) => [p.filed, p.filingDueDate]), [[true, '2026-03-31'], [false, '2026-06-30']]);
  b.must('vat_settlement_post', { period: '2026-M01' });
  const run = b.must('checklist_start', { templateId: 'vat_period', period: '2026-M02' });
  assert.ok(run.runId);

  const y = book({ at: '2027-01-20T09:00:00.000Z' });
  y.must('vat_filing_rhythm_set', { rhythm: 'annual', validFrom: '2026-01-01' });
  y.sale('2026-11-20');
  const [year] = y.must('vat_periods', { year: '2026' }).periods;
  assert.deepEqual([year.label, year.statutoryDueDate], ['2026-Y', '2027-02-28']);
  assert.match(y.must('vat_export_ech0217', { periodStart: year.periodStart, periodEnd: year.periodEnd }).xml, /<eCH-0217:reportingPeriodFrom>2026-01-01</);
  y.must('vat_mark_filed', { period: '2026-Y' });
  assert.equal(y.run('post_entry', { date: '2026-05-05', source: 'manual', lines: [{ account: y.accId('1100'), debit: 10810 }, { account: y.accId('3200'), credit: 10000, taxCode: 'UST81' }, { account: y.accId('2200'), credit: 810 }] }).error, 'period_locked');
  y.must('vat_settlement_post', { period: '2026-Y' });
});

test('US-A07.18: from a filed period on the rhythm stays, after it a change is free', () => {
  const b = book({ at: '2026-05-10T09:00:00.000Z' });
  b.sale('2026-02-01');
  b.must('vat_mark_filed', { period: '2026-Q1' });
  assert.deepEqual([b.set('annual', '2026-01-01').error, b.set('monthly', '2026-01-01').period], ['period_filed', '2026-Q1']);
  assert.equal(b.must('vat_config').config.filingRhythmStarts.monthly[0], '2026-04-01');
  assert.equal(b.set('monthly', '2026-04-01').ok, true);
  b.day('2026-08-20');
  b.sale('2026-04-10');
  b.must('vat_mark_filed', { period: '2026-M04' });
  b.must('vat_settlement_post', { period: '2026-M04' });
  // The monthly start cannot be moved out from under April, and the next day open to a change is a quarter's.
  assert.equal(b.set('monthly', '2026-07-01', { replaces: '2026-04-01' }).error, 'period_filed');
  assert.equal(b.must('vat_config').config.filingRhythmStarts.statutory[0], '2026-07-01');
  assert.deepEqual([b.set('statutory', '2026-04-01').error, b.set('statutory', '2026-04-01').period], ['period_filed', '2026-M04']);
  assert.deepEqual(b.labels('2026'), ['2026-Q1', ...M('2026', 4)]);
});

test('US-A07.18: append-only, idempotent on rows, and each company its own', () => {
  const b = book();
  const other = book({ deps: b.deps });
  const idempotencyKey = key();
  b.must('vat_filing_rhythm_set', { rhythm: 'monthly', validFrom: '2026-04-01', idempotencyKey });
  b.must('vat_filing_rhythm_set', { rhythm: 'monthly', validFrom: '2026-04-01', idempotencyKey });
  assert.equal(b.must('vat_filing_rhythm_set', { rhythm: 'monthly', validFrom: '2026-07-01' }).changed, false, 'it is monthly already');
  assert.equal(b.rows(), 1);
  assert.throws(() => b.deps.store.db.exec("UPDATE vat_filing_rhythm SET rhythm = 'annual'"), /append|immutable/i);
  assert.throws(() => b.deps.store.db.exec('DELETE FROM vat_filing_rhythm'), /append|immutable/i);
  assert.deepEqual(other.labels('2026'), Q('2026'));
  other.must('vat_filing_rhythm_set', { rhythm: 'annual', validFrom: '2026-01-01', idempotencyKey });
  assert.equal(b.labels('2026').length, 10);
  assert.equal(b.deps.store.db.prepare("SELECT COUNT(*) AS c FROM audit_log WHERE entity_kind = 'vat_filing_rhythm' AND workspace_id = ?").get(b.workspaceId).c, 1);
});

test('US-A07.18: figures entered for a quarter stand in the period that covers its first day, and a filed one keeps them', () => {
  const b = book({ at: '2026-05-10T09:00:00.000Z' });
  b.must('settings_set', { key: 'vat.entered_boxes', value: true });
  const long = [['2026-Q1', 'Grundstück Seestrasse zwölf'], ['2026-Q3', 'Emissionsrechte der Heizung']].map(([period, note]) => b.must('vat_box_add', { period, code: '280', amountMinor: 50000, note }).id);
  b.must('vat_filing_rhythm_set', { rhythm: 'annual', validFrom: '2026-01-01' });
  const year = { periodStart: '2026-01-01', periodEnd: '2026-12-31' };
  assert.equal(b.must('vat_return', year).lines.find((l) => l.code === '280').baseMinor, 100000);
  const refused = b.run('vat_export_ech0217', year);
  assert.deepEqual([refused.error, refused.maxLength], ['box_280_description', 50], 'the file has no room for both notes');
  b.day('2027-01-20');
  b.must('vat_box_remove', { id: long[1] });
  assert.match(b.must('vat_export_ech0217', year).xml, /Grundstück Seestrasse zwölf/);
  b.must('vat_mark_filed', { period: '2026-Y' });
  assert.equal(b.run('vat_box_remove', { id: long[0] }).error, 'period_filed');
});

test('US-A07.18: the checklist follows: the run of a period that is not filed any more asks for nothing, and lives again with its period (critic M1)', () => {
  const b = book({ at: '2026-04-10T09:00:00.000Z' });
  b.sale('2026-02-10');
  const start = (period, more = {}) => b.must('checklist_start', { templateId: 'vat_period', period, ...more });
  const due = () => b.must('attention_list').items.filter((i) => i.entityKind === 'checklist_run_item' && i.titleParams.vatDueState !== undefined).map((i) => i.titleParams.period);
  const q1 = start('2026-Q1').runId;
  b.day('2026-06-10');
  assert.ok(due().includes('2026-Q1'));
  b.must('vat_filing_rhythm_set', { rhythm: 'annual', validFrom: '2026-01-01' });
  assert.deepEqual(due(), [], 'nothing of the first quarter is due any more');
  const gone = b.must('checklist_get', { runId: q1 });
  assert.deepEqual([gone.status, gone.superseded, gone.abandonReason], ['abandoned', true, null]);
  for (const verb of ['checklist_item_complete', 'checklist_item_skip']) {
    assert.equal(b.run(verb, { runId: q1, itemId: gone.items[0].itemId }).error, 'not_a_filing_period', verb);
  }
  // Back before anything else was started: the run goes on with its answers.
  b.must('vat_filing_rhythm_set', { rhythm: 'statutory', validFrom: '2026-01-01' });
  assert.deepEqual([start('2026-Q1').runId, b.must('checklist_get', { runId: q1 }).status], [q1, 'open']);
  // The month starts on the same day: it gets a run of its own, never the quarter's.
  b.must('vat_filing_rhythm_set', { rhythm: 'monthly', validFrom: '2026-01-01' });
  const m1 = start('2026-M01');
  assert.deepEqual([m1.created, m1.periodLabel, m1.periodEnd], [true, '2026-M01', '2026-01-31']);
  assert.equal(start('2026-M01').runId, m1.runId);
  b.must('vat_filing_rhythm_set', { rhythm: 'statutory', validFrom: '2026-01-01' });
  const again = start('2026-Q1');
  assert.deepEqual([again.created, again.runId === q1, again.status], [true, false, 'open'], 'a run that gave its place up does not hold the period back');
  const old = b.must('checklist_get', { runId: q1 });
  assert.deepEqual([old.status, old.superseded, old.abandonReason], ['abandoned', true, null], 'a run that gave its place up keeps saying why');
  assert.equal(b.run('checklist_abandon', { runId: again.runId, reason: 'not_a_filing_period' }).error, 'invalid_input', 'the mark is no word of a person');
  // What a person abandoned stays abandoned.
  b.must('checklist_abandon', { runId: again.runId, reason: 'von Hand' });
  const byHand = start('2026-Q1');
  assert.deepEqual([byHand.created, byHand.superseded, byHand.abandonReason], [false, false, 'von Hand']);
});

test('US-A07.18: a return a person handed in keeps its period too, and an exported one gives it up (critic L2)', () => {
  const b = book({ at: '2026-04-10T09:00:00.000Z' });
  b.must('settings_set', { key: 'vat.ready_period_booking', value: 'refuse' });
  const run = b.must('checklist_start', { templateId: 'vat_period', period: '2026-Q1' }).runId;
  const done = (item) => b.deps.store.db.prepare("UPDATE checklist_run_item SET status = 'done', completed_at = '2026-04-10T09:00:00.000Z' WHERE run_id = ? AND item_id = ?").run(run, item);
  const book1 = () => b.run('post_entry', { date: '2026-02-05', source: 'manual', lines: [{ account: b.accId('1100'), debit: 10810 }, { account: b.accId('3200'), credit: 10000, taxCode: 'UST81' }, { account: b.accId('2200'), credit: 810 }] });
  done('ech0217_exported');
  assert.match(book1().sentence['de-CH'], /MWST-Abrechnung Q1\/2026 ist schon exportiert/);
  b.must('vat_filing_rhythm_set', { rhythm: 'annual', validFrom: '2026-01-01' });
  assert.equal(book1().ok, true, 'the exported quarter is no return any more');
  b.must('vat_filing_rhythm_set', { rhythm: 'statutory', validFrom: '2026-01-01' });
  done('eportal_filed');
  assert.deepEqual([b.set('annual', '2026-01-01').error, b.set('annual', '2026-01-01').period], ['period_filed', '2026-Q1']);
  assert.equal(b.must('vat_config').config.filingRhythmStarts.monthly[0], '2026-04-01');
});

test('US-A07.18: a word that a return was handed in can be taken back after a change of method, and is named by its own period (critic L3)', () => {
  const b = book({ at: '2026-04-10T09:00:00.000Z' });
  const run = b.must('checklist_start', { templateId: 'vat_period', period: '2026-Q1' }).runId;
  b.deps.store.db.prepare("UPDATE checklist_run_item SET status = 'done', completed_at = '2026-04-10T09:00:00.000Z', completed_by = 'studio', evidence_kind = 'filed_attestation', evidence_ref = '2026-04-10' WHERE run_id = ? AND item_id = 'eportal_filed'").run(run);
  b.must('vat_configure', { method: 'saldo', timing: 'soll', registered: true, saldoRates: [{ rateBp: 620 }] });
  assert.deepEqual(b.labels('2026'), ['2026-H1', '2026-H2']);
  const refused = b.set('annual', '2026-01-01');
  assert.deepEqual([refused.error, refused.period], ['period_filed', '2026-Q1']);
  // The run of the period filed now does not open over that word, by hand or by the rule (critic, round 3).
  const start = b.run('checklist_start', { templateId: 'vat_period', period: '2026-H1' });
  assert.deepEqual([start.error, start.period, start.runId], ['period_filed', '2026-Q1', run]);
  const rule = b.deps.store.db.prepare("SELECT id FROM automation_rule WHERE workspace_id = ? AND id LIKE '%checklist_autostart:vat_period%'").get(b.workspaceId)?.id;
  b.deps.clock = fixedClock('2026-07-10T09:00:00.000Z');
  const auto = b.must('checklist_start', { templateId: 'vat_period', idempotencyKey: `auto:${rule}:0123456789abcdef` });
  assert.deepEqual([auto.started, auto.skipped, auto.handedInPeriod], [false, 'handed_in', '2026-Q1']);
  assert.equal(b.set('annual', '2026-01-01').error, 'period_filed');
  b.must('checklist_item_reopen', { runId: run, itemId: 'eportal_filed' });
  b.must('checklist_start', { templateId: 'vat_period', period: '2026-H1' });
  assert.equal(b.must('checklist_get', { runId: run }).status, 'abandoned');
  assert.equal(b.set('annual', '2026-01-01').ok, true);
});

test('US-A07.18: the last filed period is the later of the seal and the word, and a run that was given up says no word', () => {
  const b = book({ at: '2026-08-10T09:00:00.000Z' });
  b.must('vat_mark_filed', { period: '2026-Q1' });
  const run = b.must('checklist_start', { templateId: 'vat_period', period: '2026-Q2' }).runId;
  b.deps.store.db.prepare("UPDATE checklist_run_item SET status = 'done' WHERE run_id = ? AND item_id = 'eportal_filed'").run(run);
  assert.equal(b.set('monthly', '2026-04-01').period, '2026-Q2');
  b.must('checklist_abandon', { runId: run, reason: 'doppelt' });
  assert.equal(b.set('monthly', '2026-04-01').ok, true);
});

test('US-A07.18: another company files, plans and hands in for itself (§H-TENANT)', () => {
  const b = book({ at: '2026-08-10T09:00:00.000Z' });
  const other = book({ deps: b.deps, at: '2026-08-10T09:00:00.000Z' });
  for (const p of ['2026-Q1', '2026-Q2']) other.must('vat_mark_filed', { period: p });
  // Its word that a later return was handed in, and its open run of the same first day, are its own too.
  const theirs = other.must('checklist_start', { templateId: 'vat_period', period: '2026-Q3' }).runId;
  b.deps.store.db.prepare("UPDATE checklist_run_item SET status = 'done' WHERE run_id = ? AND item_id = 'eportal_filed'").run(theirs);
  other.must('vat_filing_rhythm_set', { rhythm: 'monthly', validFrom: '2026-10-01' });
  assert.deepEqual([b.must('vat_config').config.comingFilingRhythms, b.must('vat_config').config.filingRhythmStarts.annual], [[], ['2025-01-01', '2026-01-01', '2027-01-01']]);
  assert.deepEqual(b.must('vat_filing_rhythm_set', { rhythm: 'annual', validFrom: '2026-01-01' }).dropped, []);
  assert.deepEqual([b.labels('2026'), other.labels('2026')], [['2026-Y'], ['2026-Q1', '2026-Q2', '2026-Q3', ...M('2026', 10)]]);
  assert.equal(b.set('monthly', '2027-01-01', { replaces: '2026-10-01' }).error, 'not_found');
  const c = book({ deps: b.deps, at: '2026-08-10T09:00:00.000Z' });
  c.must('vat_filing_rhythm_set', { rhythm: 'monthly', validFrom: '2026-07-01' });
  c.must('checklist_start', { templateId: 'vat_period', period: '2026-M07' });
  assert.equal(other.must('checklist_get', { runId: theirs }).status, 'open', 'the start of another company takes no place here');
  const cancels = b.deps.store.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE workspace_id = ? AND entity_kind = 'checklist_run' AND action = 'cancel'").get(c.workspaceId).n;
  assert.equal(cancels, 0, 'and it says of no run of theirs that it was closed');
});

test('US-A07.18: after a change to Saldo a monthly record says nothing', () => {
  const b = book({ at: '2027-02-10T09:00:00.000Z' });
  b.must('vat_filing_rhythm_set', { rhythm: 'monthly', validFrom: '2026-10-01' });
  b.must('vat_configure', { method: 'saldo', timing: 'soll', registered: true, methodChange: { validFrom: '2027-01-01' }, saldoRates: [{ rateBp: 620 }] });
  assert.deepEqual([b.labels('2026').at(-1), b.labels('2027')], ['2026-M12', ['2027-H1', '2027-H2']]);
  assert.deepEqual(b.must('vat_config').config.filingRhythm, { rhythm: 'statutory', validFrom: null });
  // The year can still be recorded, and no month is offered (critic L1, L2).
  const c = book({ at: '2026-11-10T09:00:00.000Z' });
  c.must('vat_filing_rhythm_set', { rhythm: 'monthly', validFrom: '2026-01-01' });
  c.must('vat_filing_rhythm_set', { rhythm: 'annual', validFrom: '2027-01-01' });
  c.must('vat_filing_rhythm_set', { rhythm: 'monthly', validFrom: '2027-01-01', replaces: '2027-01-01' });
  c.must('vat_configure', { method: 'saldo', timing: 'soll', registered: true, methodChange: { validFrom: '2027-01-01' }, saldoRates: [{ rateBp: 620 }] });
  const { comingFilingRhythms: coming, filingRhythmStarts: starts } = c.must('vat_config').config;
  assert.deepEqual([coming, starts.annual.at(-1), starts.monthly.at(-1)], [[], '2027-01-01', '2026-10-01']);
  assert.equal(c.set('annual', '2027-01-01').ok, true);
});

test('US-A07.18: the days a mid-year switch cut off keep their checklist and their extension (critic L5)', () => {
  const b = book({ method: 'saldo', at: '2026-07-10T09:00:00.000Z' });
  const h1 = b.must('checklist_start', { templateId: 'vat_period', period: '2026-H1' }).runId;
  b.must('vat_configure', { method: 'saldo', timing: 'soll', registered: true, saldoRates: [{ rateBp: 680 }], saldoGrant: { validFrom: '2026-04-01' } });
  b.must('vat_configure', { method: 'effektiv', timing: 'soll', registered: true, methodChange: { validFrom: '2026-04-01', basis: 'mwstv_81_2' } });
  assert.deepEqual(b.labels('2026'), ['2026-Q2', '2026-Q3', '2026-Q4']);
  assert.deepEqual([b.must('checklist_get', { runId: h1 }).superseded, b.must('checklist_get', { runId: h1 }).status], [false, 'open']);
  for (const period of ['2026-Q1', '2026-M02', '2026-Y']) {
    const r = b.run('vat_due_extend', { period, extendedUntil: '2027-12-31' });
    assert.deepEqual([r.error, r.filingPeriod], ['not_a_filing_period', '2026-H1'], period);
  }
  b.must('vat_due_extend', { period: '2026-H1', extendedUntil: '2026-10-31' });
  // An exported return over the cut-off days is still a ready one, and only for its own days.
  b.deps.store.db.prepare("UPDATE checklist_run_item SET status = 'done', completed_at = '2026-07-10T09:00:00.000Z' WHERE run_id = ? AND item_id = 'ech0217_exported'").run(h1);
  const ctx = { store: b.deps.store, workspaceId: b.workspaceId };
  assert.deepEqual([readyReturnOn(ctx, '2026-02-10')?.period, readyReturnOn(ctx, '2026-05-10')], ['2026-H1', null]);
});

test('US-A07.18: a label is a month 01 to 12, a quarter, a half or a year, and an extension names a period that is filed', () => {
  const b = book({ at: '2026-03-10T09:00:00.000Z' });
  for (const period of ['2026-M00', '2026-M13', '2026-M1', '2026-Q5', '2026-H3', '2026-YY']) assert.equal(b.run('vat_mark_filed', { period }).error, 'invalid_period', period);
  b.must('vat_due_extend', { period: '2026-Q1', extendedUntil: '2026-07-31' });
  b.must('vat_filing_rhythm_set', { rhythm: 'monthly', validFrom: '2026-01-01' });
  assert.equal(b.run('vat_due_extend', { period: '2026-Q1', extendedUntil: '2026-08-31' }).error, 'not_a_filing_period');
  assert.equal(b.run('vat_due_extend', { period: '2026-Q1', remove: true }).ok, true);
  const ids = b.deps.store.db.prepare('SELECT id FROM vat_filing_period_record WHERE workspace_id = ?').all(b.workspaceId).map((r) => r.id.split(':').at(-1));
  for (const label of ['2026-M01', '2026-M12', '2026-Q4', '2026-H2', '2026-Y']) assert.ok(ids.includes(label), label);
  assert.equal(ids.filter((l) => l.startsWith('2026-')).length, 19);
});
