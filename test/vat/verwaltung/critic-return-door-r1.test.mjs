/**
 * A07 US-A07.33, build 0b: probes of the non-author critic, round 1. What must hold: a filed period shows, exports and books
 * the figures it was filed with, whatever the computation answers today; what is live is exact arithmetic; no company, face or
 * verb sees more or less than it did. Synthetic by construction: every company, sum and date is invented.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { getAction } from '../../../dist/api/registry.js';
import { handleRest } from '../../../dist/api/rest.js';
import { fixedClock } from '../../../dist/core/clock.js';
import { makeContext } from '../../../dist/core/context.js';
import { computeVatReturn } from '../../../dist/core/vat/abrechnung.js';
import { appendKeptReturn, keptOutcomeOf } from '../../../dist/core/vat/keptReturn.js';
import { DOOR_KEYS, RETURN_READERS, vatReturnFor } from '../../../dist/core/vat/returnReaders.js';
import { VERB_EVIDENCE, liveReturnOf, readMemoOf } from '../../../dist/core/checklists/anchor.js';
import { evaluateCheck } from '../../../dist/core/checklists/checks.js';
import { world, must } from '../paid-world.mjs';

const Q1 = { periodStart: '2026-01-01', periodEnd: '2026-03-31' };
const Q2 = { periodStart: '2026-04-01', periodEnd: '2026-06-30' };
const H1 = { periodStart: '2026-01-01', periodEnd: '2026-06-30' };
const YEAR = { periodStart: '2026-01-01', periodEnd: '2026-12-31' };
const DOCUMENT = ['method', 'timing', 'vintage', 'periodStart', 'periodEnd', 'saldoActivities', 'saldoDeclarationBasis', 'lines', 'totalTaxDueMinor', 'totalInputTaxMinor', 'saldoCorrectionMinor', 'entered', 'payableMinor', 'creditMinor', 'empty'];
const FORM = Object.keys(RETURN_READERS).filter((r) => RETURN_READERS[r].takes !== 'computed');
const ctxOf = (w) => makeContext(w.store, { workspaceId: w.workspaceId, actor: 'studio', ids: w.ids, clock: fixedClock(w.now) });
const cut = (w, table) => {
  for (const { name } of w.store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = ?").all(table)) w.store.db.exec(`DROP TRIGGER "${name}"`);
};
const sql = (w, text, ...args) => w.store.db.prepare(text).run(...args).changes;
const pick = (o, keys) => Object.fromEntries(keys.filter((k) => k in o).map((k) => [k, o[k]]));
const storedOf = (w, period, seq = 1) => JSON.parse(w.store.db.prepare('SELECT answer_json AS a FROM vat_return_kept WHERE workspace_id = ? AND period = ? AND seq = ?').get(w.workspaceId, period, seq).a);
const xmlOf = (w, days, more = {}) => must(w.call('vat_export_ech0217', { ...days, ...more })).xml.replace(/generationTime>[^<]*</, 'generationTime><');
const uid = (w) => must(w.call('update_company_profile', { uid: 'CHE-123.456.788', idempotencyKey: 'uid' }));
const boxes = (w, period, list) => {
  must(w.call('settings_set', { key: 'vat.entered_boxes', value: true, idempotencyKey: 'boxes' }));
  for (const [code, amountMinor] of list) must(w.call('vat_box_add', { period, code, amountMinor, note: `Notiz ${code}`, idempotencyKey: `box-${code}` }), code);
};
/** The computation of every span throws from here on. */
const breakEngine = (w) => w.store.db.exec('ALTER TABLE tax_code RENAME TO tax_code_away');

/** effektiv: 81.00 and 24.30 owed, 16.20 deducted with a code, 162.00 input tax without one, three typed boxes, a EUR booking. */
function rich(options) {
  const w = world(options);
  uid(w);
  w.open('2025-12-31', [['1020', 120000], ['2200', -120000]]);
  w.sale('2026-01-10', 100000);
  w.sale('2026-02-10', 30000);
  w.buy('2026-02-20', 20000);
  w.book('2026-02-11', [['4400', 200000], ['1170', 16200], ['1020', -216200]]);
  const eur = must(w.call('compose_entry', { mode: 'expand', date: '2026-02-12', currency: 'EUR', fxRate: '0.95', lines: ['6500', '6570'].map((n) => ({ account: w.acc(n), side: 'debit', amount: 440, gross: true, taxCode: 'VST-M' })).concat({ account: w.acc('4400'), side: 'credit', amount: 880, gross: true, taxCode: 'VST-M' }) }));
  must(w.call('post_entry', { date: '2026-02-12', source: 'manual', description: 'Umbuchung', currency: 'EUR', fxRate: '0.95', lines: eur.lines, idempotencyKey: 'eur' }));
  w.sale('2026-05-10', 250000);
  boxes(w, '2026-Q1', [['415', 1500], ['280', 5000], ['900', 700000]]);
  return w;
}

/** Saldo with three activities on two rates and the boxes 415 and 900. */
function cafe() {
  const w = world({ method: 'none' });
  must(w.call('vat_configure', {
    method: 'saldo', timing: 'soll', registered: true, idempotencyKey: 'cfg', saldoRates: [{ rateBp: 620 }, { rateBp: 370 }],
    saldoActivities: [['a', 'Beratung', '00123', 620, '3200'], ['b', 'Handel', '00124', 370, '3400'], ['c', 'Bankett', '00125', 620, '3000']].map(([activityId, name, activityCode, rateBp, account]) => ({ activityId, name, activityCode, rateBp, accounts: [account] })),
  }));
  uid(w);
  w.sale('2026-02-10', 100016);
  w.book('2026-03-10', [['1000', 54056], ['3400', -50006, 'UST81'], ['2200', -4050]]);
  w.book('2026-05-10', [['1000', 108100], ['3000', -100000, 'UST81'], ['2200', -8100]]);
  boxes(w, '2026-H1', [['415', 1500], ['900', 700000]]);
  return w;
}

// --- What is filed, shown and booked ----------------------------------------------------------------

test('the eCH-0217 file of a filed effektiv period with typed boxes is the same to the byte after the engine moved, threw or refused', () => {
  const w = rich();
  const before = xmlOf(w, Q1);
  w.file('2026-Q1');
  assert.equal(xmlOf(w, Q1), before, 'marking moves nothing');
  const correction = xmlOf(w, Q1, { typeOfSubmission: 2 });
  assert.equal(correction, before.replace('typeOfSubmission>1<', 'typeOfSubmission>2<'));
  cut(w, 'journal_line');
  assert.equal(sql(w, "UPDATE journal_line SET tax_code = 'EXPORT0' WHERE tax_code = 'UST81' AND base_credit_minor = 100000"), 1);
  assert.equal(xmlOf(w, Q1), before);
  assert.equal(xmlOf(w, Q1, { typeOfSubmission: 1 }), before);
  assert.notEqual(xmlOf(w, Q1, { typeOfSubmission: 2 }), correction);
  breakEngine(w);
  assert.equal(xmlOf(w, Q1), before);
});

test('the same for Saldo with three activities, box 415 and 900: file, cross-check and settlement entry keep the filed figures', () => {
  const w = cafe();
  const before = xmlOf(w, H1);
  const check = must(w.call('vat_export_ech0217', H1)).taxCrossCheck;
  w.file('2026-H1');
  const preview = must(w.call('vat_settlement_preview', { period: '2026-H1' }));
  const filed = must(w.call('vat_return', H1));
  assert.deepEqual([filed.reconciled, filed.bridge.kind, filed.inputTaxCheck.kind, filed.saldoCorrectionMinor], [null, 'notApplicable', 'notApplicable', 1500]);
  cut(w, 'vat_saldo_activity');
  cut(w, 'vat_saldo_activity_account');
  cut(w, 'vat_saldo_rate');
  // The approval reads other rates from here on: every Saldo figure of today is another one.
  for (const { name } of w.store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'vat_saldo%'").all()) {
    cut(w, name);
    if (w.store.db.prepare(`SELECT 1 FROM pragma_table_info('${name}') WHERE name = 'rate_bp'`).get()) sql(w, `UPDATE ${name} SET rate_bp = 530 WHERE rate_bp = 620`);
  }
  const today = must(computeVatReturn(ctxOf(w), H1));
  assert.notEqual(today.payableMinor, filed.payableMinor, 'the engine moved');
  const now = must(w.call('vat_return', H1));
  assert.deepEqual(pick(now, DOCUMENT), pick(filed, DOCUMENT));
  assert.deepEqual([now.reconciled, now.bridge.kind, now.bridge.unexplainedMinor, now.inputTaxCheck.kind], [null, 'notApplicable', 0, 'notApplicable']);
  assert.equal(xmlOf(w, H1), before);
  assert.deepEqual(must(w.call('vat_export_ech0217', H1)).taxCrossCheck, check);
  assert.deepEqual(must(w.call('vat_settlement_preview', { period: '2026-H1' })), preview);
  const posted = must(w.call('vat_settlement_post', { period: '2026-H1', idempotencyKey: 'st' }));
  assert.deepEqual([posted.lines, posted.netMinor], [preview.lines, preview.netMinor]);
  assert.equal(preview.declared.netMinor, filed.payableMinor);
  const { d, c } = w.store.db.prepare('SELECT SUM(base_debit_minor) AS d, SUM(base_credit_minor) AS c FROM journal_line WHERE entry_id = ?').get(posted.entryId);
  assert.equal(d, c);
});

test('every reader of a filed period still answers through its verb when the computation throws, with the filed sum', () => {
  const w = rich();
  w.file('2026-Q1');
  const net = (r) => r.payableMinor - r.creditMinor;
  const filed = net(must(w.call('vat_return', Q1)));
  breakEngine(w);
  const back = must(w.call('vat_return', Q1));
  assert.deepEqual([net(back), back.computed, back.keptDifference, back.reconciled, back.bridge], [filed, { ok: false, error: 'compute_failed' }, { comparable: false, code: 'compute_failed' }, null, null]);
  assert.deepEqual([back.inputTaxCheck.kind, back.inputTaxCheck.driftMinor, back.reconciliation.driftMinor], ['unavailable', null, null]);
  assert.equal(must(w.call('vat_settlement_preview', { period: '2026-Q1' })).declared.netMinor, filed);
  assert.equal(net(must(w.call('export_vat', { period: '2026-Q1' }))), filed);
  assert.equal(net(must(w.call('ledger_qa', { question: 'MWST', ...Q1 })).figures), filed);
  const p = { label: '2026-Q1', ...Q1 };
  const memo = readMemoOf(ctxOf(w), { anchor: 'vat_return' }, p);
  assert.deepEqual([memo.anchor.ok, evaluateCheck(ctxOf(w), 'abstimmung_resolved', p, memo).reason], [true, 'compute_failed']);
  // The list of today's bookings has nothing to list: refused with the code, no exception.
  assert.equal(w.call('vat_period_checks', Q1).error, 'compute_failed');
});

test('what each reader takes is the table of the design, and the readers no other test drives show the filed sum through their verb', () => {
  const taking = (what) => Object.keys(RETURN_READERS).filter((r) => RETURN_READERS[r].takes === what).sort();
  assert.deepEqual(taking('both'), ['vat_period_checks', 'vat_return']);
  assert.deepEqual(taking('computed'), ['credit_measure', 'saldo_eligibility', 'vat_bookings_export', 'vat_export_ech0217_correction']);
  assert.deepEqual(taking('form').length, 14);
  const w = rich();
  w.file('2026-Q1');
  cut(w, 'journal_line');
  sql(w, "UPDATE journal_line SET tax_code = 'EXPORT0' WHERE tax_code = 'UST81' AND base_credit_minor = 100000");
  const chart = must(w.call('insights_chart_data', { chart: { measure: 'vat_due', groupBy: 'quarter', period: 'this_year' } }));
  // 105.30 owed less 1.20 deducted (16.20 with its code, 15.00 typed back on 415).
  assert.match(JSON.stringify(chart), /\b10410\b/);
  assert.match(must(w.call('month_end_checklist', { period: '2026-02' })).items.find((i) => /payableMinor/.test(i.note ?? '')).note, /basis=computed$/);
});

// --- The live comparison ----------------------------------------------------------------------------

test('the live comparison is exact on both sides whatever moves: kept total, books, today, each booking and the kept difference sum up', () => {
  let seed = 7;
  const rnd = (n) => (seed = (seed * 48271) % 2147483647) % n;
  let [output, input] = [0, 0];
  for (let round = 0; round < 25; round += 1) {
    const w = rich();
    w.file('2026-Q1');
    const stored = storedOf(w, '2026-Q1');
    cut(w, 'journal_line');
    const lines = w.store.db.prepare("SELECT l.id, l.tax_code AS code, l.currency AS currency, a.number AS acc FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id JOIN account a ON a.id = l.account_id WHERE e.date BETWEEN '2026-01-01' AND '2026-03-31' ORDER BY l.id").all();
    for (const l of lines) {
      // In every second round the EUR booking stays whole, so its Rappen of conversion rounding is in the sum.
      if (rnd(3) !== 0 || (round % 2 === 0 && l.currency === 'EUR')) continue;
      if (l.code === 'UST81') sql(w, "UPDATE journal_line SET tax_code = 'EXPORT0' WHERE id = ?", l.id);
      else if (l.code === 'VST-M') sql(w, 'UPDATE journal_line SET tax_code = NULL WHERE id = ?', l.id);
      else if (l.acc === '2200') sql(w, 'UPDATE journal_line SET base_credit_minor = base_credit_minor + ?, credit_minor = credit_minor + ? WHERE id = ?', 1 + rnd(900), 0, l.id);
      else if (l.acc === '1170') sql(w, 'UPDATE journal_line SET base_debit_minor = base_debit_minor + ? WHERE id = ?', 1 + rnd(900), l.id);
    }
    const r = must(w.call('vat_return', Q1));
    const c = must(w.call('vat_period_checks', Q1));
    assert.deepEqual(pick(r, DOCUMENT), pick(stored, DOCUMENT));
    const [k, t] = [stored, r.computed];
    assert.equal(r.reconciliation.driftMinor, k.totalTaxDueMinor - t.reconciliation.outputVatBookedMinor);
    assert.equal(r.bridge.unexplainedMinor, r.reconciliation.driftMinor);
    assert.equal(r.inputTaxCheck.returnMinor - r.inputTaxCheck.bookedMinor - r.inputTaxCheck.roundingMinor, r.inputTaxCheck.driftMinor);
    // The typed 415 (15.00) books nothing: the coded deduction of the kept form is its total and that figure.
    assert.equal(r.inputTaxCheck.returnMinor, k.totalInputTaxMinor + 1500);
    if (round % 2 === 0) assert.equal(r.inputTaxCheck.roundingMinor, 1);
    assert.equal(r.reconciled, r.reconciliation.driftMinor === 0 && r.inputTaxCheck.driftMinor === 0);
    for (const [part, drift, kept] of [[c.difference, r.reconciliation.driftMinor, k.totalTaxDueMinor - t.totalTaxDueMinor], [c.inputDifference, r.inputTaxCheck.driftMinor, k.totalInputTaxMinor - t.totalInputTaxMinor]]) {
      if (drift === 0) { assert.equal(part, null); continue; }
      assert.deepEqual([part.differenceMinor, part.keptDifferenceMinor ?? 0, part.unattributedMinor], [drift, kept, 0]);
      assert.equal(part.rows.reduce((n, x) => n + x.amountMinor, 0) + kept, drift);
      if (kept !== 0) part === c.difference ? (output += 1) : (input += 1);
    }
  }
  assert.ok(output > 3 && input > 3, `both sides drifted: ${output}, ${input}`);
});

test('F1 (repaired after the round): a Ziffer the filed form shows opens its bookings, or answers an empty list, never not_found', () => {
  const w = rich();
  w.file('2026-Q1');
  cut(w, 'journal_line');
  sql(w, "UPDATE journal_line SET tax_code = 'EXPORT0' WHERE tax_code = 'UST81'");
  const shown = must(w.call('vat_return', Q1)).lines.filter((l) => l.entryIds.length > 0).map((l) => l.code);
  assert.ok(shown.includes('303'));
  // The screen shows the kept form and asks for the bookings of the Ziffer a person clicks.
  for (const code of shown) must(w.call('vat_period_checks', { ...Q1, code }), `the Ziffer ${code} of the shown form`);
});

test('turnover that moves between two activities on one Ziffer is named as a difference of the activities', () => {
  const w = cafe();
  w.file('2026-H1');
  cut(w, 'journal_line');
  assert.equal(sql(w, 'UPDATE journal_line SET account_id = ? WHERE base_credit_minor = 100016', w.acc('3000')), 1);
  const { places } = must(w.call('vat_return', H1)).keptDifference;
  // 1'000.16 net and its 81.01 go from Beratung to Bankett; Ziffer 323 and what is owed stay.
  assert.deepEqual(places, [['a', 108117, 0], ['c', 108100, 216217]].map(([activityId, keptBaseMinor, computedBaseMinor]) => ({ code: '323', activityId, keptBaseMinor, computedBaseMinor, keptTaxMinor: 0, computedTaxMinor: 0 })));
});

// --- Spans, rhythms, corrections --------------------------------------------------------------------

test('monthly and annual books, a month of a quarter, a year over kept quarters: kept for exactly the filed days, else computed and named', () => {
  const w = rich();
  w.file('2026-Q1', '2026-Q2');
  cut(w, 'journal_line');
  sql(w, "UPDATE journal_line SET tax_code = 'EXPORT0' WHERE tax_code = 'UST81'");
  const ctx = ctxOf(w);
  for (const [days, touched] of [[YEAR, ['2026-Q1', '2026-Q2']], [H1, ['2026-Q1', '2026-Q2']], [{ periodStart: '2026-03-01', periodEnd: '2026-03-31' }, ['2026-Q1']], [{ periodStart: '2026-01-01', periodEnd: '2026-03-30' }, ['2026-Q1']], [{ periodStart: '2026-01-02', periodEnd: '2026-04-01' }, ['2026-Q1', '2026-Q2']]]) {
    for (const reader of FORM) {
      const a = must(vatReturnFor(ctx, reader, days));
      const { ok: _ok, ...today } = computeVatReturn(ctx, days);
      assert.deepEqual([a.basis, a.overSealed.map((s) => s.period), a.keptState], ['computed', touched, undefined], reader);
      assert.deepEqual(Object.fromEntries(Object.entries(a).filter(([k]) => k !== 'ok' && !DOOR_KEYS.includes(k))), today, reader);
    }
  }
  const year = must(w.call('vat_annual_reconciliation', { year: '2026' }));
  assert.equal(year.vorsteuer.declaredZiffer400405Minor, year.periods.reduce((n, p) => n + p.ziffer400405Minor, 0));
  assert.deepEqual(year.periods.map((p) => p.ziffer399Minor), [10530, 20250, 0, 0]);
});

test('after a correction row: form, settlement, sum paid and comparison are the corrected ones; file 1, hash and signed points stay the filing', () => {
  const w = rich();
  w.file('2026-Q1');
  const p = { label: '2026-Q1', ...Q1 };
  const evidence = (verb) => VERB_EVIDENCE[verb](ctxOf(w), p, readMemoOf(ctxOf(w), { anchor: 'vat_return' }, p));
  const [hash, ref, xml] = [evidence('vat_return').hash, evidence('vat_export_ech0217').ref, xmlOf(w, Q1)];
  cut(w, 'journal_line');
  sql(w, "UPDATE journal_line SET tax_code = 'EXPORT0' WHERE tax_code = 'UST81' AND base_credit_minor = 100000");
  const ctx = ctxOf(w);
  const today = must(computeVatReturn(ctx, Q1));
  w.store.tx(() => appendKeptReturn(ctx, { period: '2026-Q1', ...Q1, origin: 'correction', outcome: keptOutcomeOf(today), reductionsLine: 'in_200', reductionsBaseMinor: 0, idempotencyKey: 'c' }));
  assert.deepEqual([evidence('vat_return').hash, evidence('vat_export_ech0217').ref, xmlOf(w, Q1)], [hash, ref, xml]);
  assert.equal(must(w.call('vat_settlement_preview', { period: '2026-Q1' })).declared.netMinor, today.payableMinor - today.creditMinor);
  assert.equal(must(w.call('vat_return', Q1)).bridge.returnMinor, today.totalTaxDueMinor);
  assert.equal(must(vatReturnFor(ctx, 'vat_export_ech0217', Q1)).kept.seq, 1);
  assert.deepEqual(must(w.call('vat_return', Q1)).keptDifference.places, []);
});

test('test 13c of the design: a stored text of an older shape reads through every form reader, and a key it lacks stays absent', () => {
  const w = rich();
  w.file('2026-Q1');
  cut(w, 'vat_return_kept');
  const old = storedOf(w, '2026-Q1');
  for (const k of ['settlement', 'inputTaxCheck', 'bridge', 'saldoDeclarationBasis', 'entered']) delete old[k];
  sql(w, 'UPDATE vat_return_kept SET answer_json = ?', JSON.stringify(old));
  for (const reader of FORM) {
    const a = must(vatReturnFor(ctxOf(w), reader, Q1), reader);
    assert.deepEqual([a.basis, 'entered' in a, a.bridge.kind, a.inputTaxCheck.kind, a.kept.comparisonAtMark.bridge], ['kept', false, 'match', 'open', null], reader);
  }
  assert.equal(liveReturnOf(ctxOf(w), { label: '2026-Q1', ...Q1 }).ok, true);
});

// --- Who sees what ----------------------------------------------------------------------------------

test('two companies filed the same quarter in one database: each reads its own row, difference, notice and overSealed', () => {
  const a = rich();
  const b = world({ store: a.store, ids: a.ids, name: 'Muster Zwei GmbH' });
  b.sale('2026-02-10', 700000);
  a.file('2026-Q1');
  b.file('2026-Q1');
  cut(a, 'vat_return_kept');
  sql(a, "UPDATE vat_return_kept SET origin = 'upgrade', return_revision = 3 WHERE workspace_id = ?", a.workspaceId);
  for (const [w, tax] of [[a, 10530], [b, 56700]]) {
    const r = must(w.call('vat_return', Q1));
    assert.equal(r.totalTaxDueMinor, tax);
    const own = w.store.db.prepare('SELECT id FROM vat_return_kept WHERE workspace_id = ?').get(w.workspaceId).id;
    assert.equal(r.kept.id, own);
  }
  assert.deepEqual([must(a.call('vat_period_checks', Q2)).keptNotices.length, must(b.call('vat_period_checks', Q2)).keptNotices.length], [1, 0]);
  assert.deepEqual(must(b.call('vat_return', { periodStart: '2026-02-01', periodEnd: '2026-02-28' })).overSealed.length, 1);
});

test('Studio, agent and REST answer the same for a filed period, and nothing in it is new to a reader of the computed return', () => {
  const w = rich();
  const before = must(w.call('vat_return', Q1));
  w.file('2026-Q1');
  cut(w, 'journal_line');
  sql(w, "UPDATE journal_line SET tax_code = 'EXPORT0' WHERE tax_code = 'UST81' AND base_credit_minor = 100000");
  const studio = w.call('vat_return', Q1);
  assert.deepEqual(w.call('vat_return', Q1, 'agent'), studio);
  assert.deepEqual(handleRest('vat_return', { workspaceId: w.workspaceId, ...Q1 }, w.deps('agent')).body, studio);
  // Texts of the answer: the ones the computed return had, and the words of the door.
  const texts = (v, out = new Set()) => {
    if (typeof v === 'string') out.add(v);
    else if (v !== null && typeof v === 'object') for (const x of Object.values(v)) texts(x, out);
    return out;
  };
  const known = new Set([...texts(before), ...texts(computeVatReturn(ctxOf(w), Q1)), ...texts(studio.kept), ...studio.keptDifference.places.map((x) => x.code), 'kept']);
  assert.deepEqual([...texts(studio)].filter((x) => !known.has(x)), []);
  assert.deepEqual(Object.keys(studio.kept).sort(), ['comparisonAtMark', 'earlier', 'id', 'origin', 'period', 'returnRevision', 'seq', 'takenAt', 'tillVersion']);
});

test('a restored company shows the filed figures with the ids of its own bookings, and its first file is the same return', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'till-door-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const w = rich();
  w.file('2026-Q1');
  const xml = xmlOf(w, Q1);
  const deps = { ...w.deps('studio'), embedder: true, backupDir: dir };
  const saved = must(getAction('create_backup').run(deps, { workspaceId: w.workspaceId, idempotencyKey: 'b' }));
  const back = must(getAction('restore_backup').run(deps, { source: saved.artifactRef, newWorkspaceName: 'Beispiel Werkstatt GmbH', confirmed: true, idempotencyKey: 'r' }));
  const r = { ...w, workspaceId: back.workspaceId, call: (verb, input) => getAction(verb).run(deps, { workspaceId: back.workspaceId, ...input }) };
  const answer = must(r.call('vat_return', Q1));
  assert.deepEqual([answer.basis, answer.keptDifference.places, answer.totalTaxDueMinor], ['kept', [], 10530]);
  const own = new Set(w.store.db.prepare('SELECT id FROM journal_entry WHERE workspace_id = ?').all(back.workspaceId).map((e) => e.id));
  assert.ok(answer.lines.flatMap((l) => l.entryIds).every((id) => own.has(id)));
  assert.equal(xmlOf(r, Q1), xml);
});

test('the notice of a later revision also stands in the checks of a half-year and of an annual book', () => {
  const w = cafe();
  w.file('2026-H1');
  cut(w, 'vat_return_kept');
  sql(w, "UPDATE vat_return_kept SET origin = 'upgrade', return_revision = 1");
  assert.deepEqual(must(w.call('vat_period_checks', { periodStart: '2026-07-01', periodEnd: '2026-12-31' })).keptNotices.map((n) => n.period), ['2026-H1']);
  assert.deepEqual(must(w.call('vat_period_checks', H1)).keptNotices, []);
});
