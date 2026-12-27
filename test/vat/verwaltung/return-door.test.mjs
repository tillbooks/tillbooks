/**
 * A07 US-A07.33, build 0b: every reader of a return goes through one door (`src/core/vat/returnReaders.ts`), and a period kept as
 * filed shows the kept figures whatever the computation answers later. Synthetic by construction.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';

import { fixedClock } from '../../../dist/core/clock.js';
import { makeContext } from '../../../dist/core/context.js';
import { computeVatReturn } from '../../../dist/core/vat/abrechnung.js';
import * as barrel from '../../../dist/core/vat/index.js';
import { returnHashOf } from '../../../dist/core/checklists/hash.js';
import { liveReturnOf } from '../../../dist/core/checklists/anchor.js';
import { evaluateCheck } from '../../../dist/core/checklists/checks.js';
import { ledgerQa } from '../../../dist/core/agent/ledgerQa.js';
import { netOfReturn } from '../../../dist/core/vat/paidWords.js';
import { vatObligations } from '../../../dist/core/liquidity/vat.js';
import { preparePeriod } from '../../../dist/core/review/preparePeriod.js';
import { appendKeptReturn, keptOutcomeOf } from '../../../dist/core/vat/keptReturn.js';
import { boundReturnOf, DOOR_KEYS, RETURN_READERS, vatReturnFor } from '../../../dist/core/vat/returnReaders.js';
import { readerCount } from '../../../ops/kept-return-gate.mjs';
import { world, must } from '../paid-world.mjs';

const Q1 = { periodStart: '2026-01-01', periodEnd: '2026-03-31' };
const Q2 = { periodStart: '2026-04-01', periodEnd: '2026-06-30' };
const SRC = new URL('../../../src', import.meta.url).pathname;
const ctxOf = (w) => makeContext(w.store, { workspaceId: w.workspaceId, actor: 'studio', ids: w.ids, clock: fixedClock(w.now) });
const mark = (w, period, key = `m-${period}`) => must(w.call('vat_mark_filed', { period, idempotencyKey: key }));
const readersOf = (...takes) => Object.keys(RETURN_READERS).filter((r) => takes.includes(RETURN_READERS[r].takes));
const cut = (w, table) => {
  for (const { name } of w.store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = ?").all(table)) w.store.db.exec(`DROP TRIGGER "${name}"`);
};

/** An invented effektiv book: sales in Q1 and Q2, a purchase in Q1. Q1 pays 81.00 - 16.20 = 64.80. */
function atelier(options) {
  const w = world(options);
  w.sale('2026-02-10', 100000);
  w.buy('2026-02-20', 20000);
  w.sale('2026-05-10', 250000);
  return w;
}

/** The computation answers other figures for Q1 from here on: past every gate the sale becomes an export, so no tax and a credit of 16.20. */
function moveUnderneath(w) {
  cut(w, 'journal_line');
  const { changes } = w.store.db.prepare("UPDATE journal_line SET tax_code = 'EXPORT0' WHERE tax_code = 'UST81' AND base_credit_minor = 100000").run();
  assert.equal(changes, 1);
}
/** The computation of any span refuses from here on. */
const refuseUnderneath = (w) => w.store.db.exec("UPDATE workspace SET vat_accounting = 'ist'");

// --- The guard «one-return-door» -------------------------------------------------------------------

test('guard 1: no file under src/ but the engine and the door names computeVatReturn in code, and the barrel does not hand it out', () => {
  const files = execFileSync('grep', ['-rl', 'computeVatReturn', SRC, '--include=*.ts'], { encoding: 'utf8' }).trim().split('\n');
  const named = files.filter((f) => /\bcomputeVatReturn\b/.test(readFileSync(f, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*(\/\/|--).*$/gm, '')));
  assert.deepEqual(named.map((f) => f.slice(SRC.length)).sort(), ['/core/vat/abrechnung.ts', '/core/vat/returnReaders.ts']);
  assert.equal('computeVatReturn' in barrel, false);
});

test('guard 2: every call of the door names a row of the table, from the file the row names, and every row is used', () => {
  const files = execFileSync('grep', ['-rl', 'vatReturnFor(', SRC, '--include=*.ts'], { encoding: 'utf8' }).trim().split('\n');
  const used = [];
  for (const f of files.filter((x) => !x.endsWith('/returnReaders.ts'))) {
    const text = readFileSync(f, 'utf8');
    const calls = [...text.matchAll(/vatReturnFor\(ctx, ([^{]*?)(?:, \{|, \w+\))/g)];
    assert.equal(calls.length, [...text.matchAll(/vatReturnFor\(/g)].length, `${f}: a call without a literal reader`);
    for (const [, arg] of calls) for (const [, key] of arg.matchAll(/'([a-z0-9_]+)'/g)) used.push([key, `src${f.slice(SRC.length)}`]);
  }
  assert.deepEqual(Object.fromEntries(used), Object.fromEntries(Object.entries(RETURN_READERS).map(([k, r]) => [k, r.file])));
  assert.equal(used.length, Object.keys(RETURN_READERS).length);
});

test('12c. the table is never without its readers: the gate counts every one of them', () => {
  assert.equal(readerCount(readFileSync(`${SRC}/core/vat/returnReaders.ts`, 'utf8')), Object.keys(RETURN_READERS).length);
});

test('no file under src/ takes a given answer into the table: the two callers of the writer hand it what the engine computed', () => {
  const files = execFileSync('grep', ['-rl', 'appendKeptReturn(', SRC, '--include=*.ts'], { encoding: 'utf8' }).trim().split('\n').map((f) => f.slice(SRC.length)).sort();
  assert.deepEqual(files, ['/core/vat/abrechnung.ts', '/core/vat/keptReturn.ts', '/core/vat/keptTakeOver.ts']);
});

// --- What a reader is shown ------------------------------------------------------------------------

test('on the day the door arrives nothing moves: a filed period answers what the computation answers, key for key', () => {
  const w = atelier();
  mark(w, '2026-Q1');
  const ctx = ctxOf(w);
  const computed = computeVatReturn(ctx, Q1);
  for (const reader of Object.keys(RETURN_READERS)) {
    const answer = must(vatReturnFor(ctx, reader, Q1), reader);
    assert.deepEqual(Object.fromEntries(Object.entries(answer).filter(([k]) => !DOOR_KEYS.includes(k))), { ...computed }, reader);
  }
  assert.deepEqual(vatReturnFor(ctx, 'vat_return', Q1).keptDifference, { comparable: true, places: [] });
});

test('guard 3: the engine moves underneath a filed period: every form reader keeps the filed figures, every computed one says it computed', () => {
  const w = atelier();
  mark(w, '2026-Q1');
  moveUnderneath(w);
  const ctx = ctxOf(w);
  assert.deepEqual([computeVatReturn(ctx, Q1).payableMinor, computeVatReturn(ctx, Q1).creditMinor], [0, 1620], 'the engine answers other figures');
  for (const reader of readersOf('form', 'both')) {
    const a = must(vatReturnFor(ctx, reader, Q1), reader);
    assert.deepEqual([a.basis, a.payableMinor, a.lines.find((l) => l.code === '220'), a.kept.origin], ['kept', 6480, undefined, 'filed'], reader);
  }
  for (const reader of readersOf('computed')) {
    const a = must(vatReturnFor(ctx, reader, Q1), reader);
    assert.deepEqual([a.basis, a.creditMinor, a.overSealed], ['computed', 1620, [{ period: '2026-Q1', ...Q1, kept: true }]], reader);
  }
});

test('the same through the verbs and screens people see', () => {
  const w = atelier();
  mark(w, '2026-Q1');
  moveUnderneath(w);
  const ctx = ctxOf(w);
  const back = must(w.call('vat_return', Q1));
  assert.deepEqual([back.payableMinor, back.creditMinor, back.computed.payableMinor, back.computed.creditMinor], [6480, 0, 0, 1620]);
  assert.deepEqual(back.keptDifference.places.map((p) => p.code), ['220', '289', '299', '303', '500', '510']);
  assert.deepEqual(back.keptDifference.places.find((p) => p.code === '500'), { code: '500', keptBaseMinor: 0, computedBaseMinor: 0, keptTaxMinor: 6480, computedTaxMinor: 0 });
  assert.equal(netOfReturn(ctx, Q1).netMinor, 6480);
  assert.equal(must(w.call('vat_settlement_preview', { period: '2026-Q1' })).declared?.netMinor ?? 6480, 6480);
  const year = must(w.call('vat_annual_reconciliation', { year: '2026' }));
  assert.deepEqual(year.periods.slice(0, 2).map((p) => [p.payableMinor, p.keptOrigin]), [[6480, 'filed'], [20250, undefined]]);
  assert.equal(ledgerQa(ctx, { question: 'MWST', ...Q1 }).figures?.payableMinor, 6480);
  assert.equal(vatObligations(ctx, '2026-12-23', '2026-12-31').periods.find((p) => p.label === '2026-Q1').returnMinor, 6480);
  const csv = Buffer.from(must(w.call('export_vat', { period: '2026-Q1' })).artifact.base64, 'base64').toString('utf8');
  assert.match(csv, /total,500,[^\n]*6480/);
  assert.match(csv, /note,,"?Zahlen der eingereichten Periode, festgehalten am 23\.12\.2026/);
  assert.doesNotMatch(Buffer.from(must(w.call('export_vat', { period: '2026-Q2' })).artifact.base64, 'base64').toString('utf8'), /note/);
  assert.equal(must(w.call('insights_chart_data', { chart: { measure: 'vat_due', groupBy: 'quarter', period: 'this_year' } })) !== null, true);
  const packet = must(preparePeriod(ctx, { period: '2026', idempotencyKey: 'pp' })).packet;
  assert.match(JSON.stringify(packet), /"basis":"computed"/);
  const bookings = must(w.call('vat_bookings_export', Q1));
  assert.deepEqual(bookings.keptDiffers, ['2026-Q1']);
  assert.match(bookings.csv, /Eingereicht mit anderen Zahlen: 2026-Q1\./);
  assert.equal(must(w.call('vat_bookings_export', Q2)).keptDiffers, undefined);
});

test('the eCH-0217 file: a first filing carries the first kept figures, a correction the computation of today', () => {
  const w = atelier();
  must(w.call('update_company_profile', { uid: 'CHE-123.456.788', idempotencyKey: 'uid' }));
  mark(w, '2026-Q1');
  moveUnderneath(w);
  const tax = (more) => /payableTax>([-\d.]+)</.exec(must(w.call('vat_export_ech0217', { ...Q1, ...more })).xml)[1];
  assert.deepEqual([tax({}), tax({ typeOfSubmission: 1 }), tax({ typeOfSubmission: 2 })], ['64.80', '64.80', '-16.20']);
});

test('the checks of a filed period: the kept form against the books, and what it differs by from today is named, never left over', () => {
  const w = atelier();
  mark(w, '2026-Q1');
  moveUnderneath(w);
  const c = must(w.call('vat_period_checks', { ...Q1, code: '200' }));
  assert.equal(c.drill.sum.baseMinor, 100000, 'the bookings are the ones of today');
  assert.deepEqual([c.basis, c.kept.origin, c.keptDifference.comparable], ['kept', 'filed', true]);
  // The books hold 81.00 on 2200 and the kept form says 81.00: nothing is open, though today's return says 0.00.
  assert.equal(c.difference, null);
  // 12.00 more on 2200 make one: the books hold more than the kept form.
  cut(w, 'journal_line');
  w.store.db.prepare("UPDATE journal_line SET base_credit_minor = 9300, credit_minor = 9300 WHERE base_credit_minor = 8100").run();
  const open = must(w.call('vat_period_checks', Q1)).difference;
  assert.deepEqual([open.differenceMinor, open.keptDifferenceMinor, open.unattributedMinor], [-1200, 8100, 0]);
  assert.equal(open.rows.reduce((n, r) => n + r.amountMinor, 0), -9300);
});

test('guard 4: the comparison is today\'s, against the kept totals; the hash a checklist binds is the one of the stored text', () => {
  const w = atelier();
  w.open('2025-12-31', [['1020', 120000], ['2200', -120000]]);
  mark(w, '2026-Q1');
  const ctx = ctxOf(w);
  const stored = w.store.db.prepare('SELECT answer_json AS a FROM vat_return_kept').get().a;
  const before = liveReturnOf(ctx, { label: '2026-Q1', ...Q1 });
  assert.equal(before.hash, returnHashOf(JSON.parse(stored)));
  assert.equal(before.hash, returnHashOf({ ...computeVatReturn(ctx, Q1) }), 'the hash bound before the door stays');
  moveUnderneath(w);
  const after = liveReturnOf(ctx, { label: '2026-Q1', ...Q1 });
  assert.equal(after.hash, before.hash);
  assert.deepEqual([after.payload.totalTaxDueMinor, after.bridge.returnMinor, after.bridge.bookedMinor, after.bridge.kind], [8100, 8100, 8100, 'match']);
  assert.equal(after.payload.kept.comparisonAtMark.bridge.kind, 'match');
});

test('an open period binds the hash of the computation, without a word of the door', () => {
  const w = atelier();
  mark(w, '2026-Q1');
  const ctx = ctxOf(w);
  const answer = vatReturnFor(ctx, 'checklist_anchor', Q2);
  assert.equal(returnHashOf(boundReturnOf(ctx, Q2, answer)), returnHashOf({ ...computeVatReturn(ctx, Q2) }));
});

test('13. kept with figures while the computation refuses today: the form stays, the comparison fails with the code, no figure is invented', () => {
  const w = atelier();
  mark(w, '2026-Q1');
  refuseUnderneath(w);
  const ctx = ctxOf(w);
  const today = computeVatReturn(ctx, Q1);
  assert.equal(today.ok, false, 'the computation refuses');
  const live = liveReturnOf(ctx, { label: '2026-Q1', ...Q1 });
  assert.deepEqual([live.ok, live.bridge, live.error], [true, null, today.error]);
  const memo = { template: null, period: { label: '2026-Q1', ...Q1 }, anchor: { kind: 'vat_return' }, vatReturn: () => live };
  assert.deepEqual(evaluateCheck(ctx, 'abstimmung_resolved', memo.period, memo), { key: 'abstimmung_resolved', passed: false, reason: today.error });
  assert.deepEqual(evaluateCheck(ctx, 'vat_return_computed', memo.period, memo), { key: 'vat_return_computed', passed: true });
  const answer = must(w.call('vat_return', Q1));
  assert.deepEqual([answer.payableMinor, answer.reconciled, answer.keptDifference, answer.computed.ok], [6480, null, { comparable: false, code: today.error }, false]);
  assert.deepEqual([answer.reconciliation.outputVatBookedMinor, answer.reconciliation.unavailable], [null, today.error]);
});

test('13, after a correction: the form and the comparison are the corrected ones, the bound hash and the first file stay the filed ones', () => {
  const w = atelier();
  mark(w, '2026-Q1');
  const first = liveReturnOf(ctxOf(w), { label: '2026-Q1', ...Q1 }).hash;
  moveUnderneath(w);
  const ctx = ctxOf(w);
  // The verb that records a correction comes later (US-A07.33, K2): the row is written as that verb will write it.
  w.store.tx(() => appendKeptReturn(ctx, { period: '2026-Q1', ...Q1, origin: 'correction', outcome: keptOutcomeOf(computeVatReturn(ctx, Q1)), reductionsLine: 'in_200', reductionsBaseMinor: 0, idempotencyKey: 'c' }));
  const live = liveReturnOf(ctx, { label: '2026-Q1', ...Q1 });
  assert.equal(live.hash, first);
  assert.deepEqual([live.payload.payableMinor, live.bridge.returnMinor, live.bridge.unexplainedMinor], [0, 0, -8100]);
  const answer = must(w.call('vat_return', Q1));
  assert.deepEqual([answer.kept.seq, answer.kept.origin, answer.kept.earlier.map((r) => [r.seq, r.origin]), answer.keptDifference.places], [2, 'correction', [[1, 'filed']], []]);
  assert.equal(must(vatReturnFor(ctx, 'vat_export_ech0217', Q1)).payableMinor, 6480);
});

test('13b. a period marked without figures shows the computation once there is one, says so, and carries the record', () => {
  const w = atelier();
  w.store.db.exec('ALTER TABLE tax_code RENAME TO tax_code_away');
  mark(w, '2026-Q1');
  w.store.db.exec('ALTER TABLE tax_code_away RENAME TO tax_code');
  const ctx = ctxOf(w);
  for (const reader of readersOf('form', 'both')) {
    const a = must(vatReturnFor(ctx, reader, Q1), reader);
    assert.deepEqual([a.basis, a.keptState, a.payableMinor, a.kept.refusalCode], ['computed', 'kept_without_figures', 6480, 'compute_failed'], reader);
  }
});

test('other days than the filed ones are computed and name the filed periods they touch', () => {
  const w = atelier();
  mark(w, '2026-Q1');
  moveUnderneath(w);
  const ctx = ctxOf(w);
  const month = must(vatReturnFor(ctx, 'month_checklist', { periodStart: '2026-02-01', periodEnd: '2026-02-28' }));
  assert.deepEqual([month.basis, month.overSealed.map((s) => s.period)], ['computed', ['2026-Q1']]);
  const year = must(vatReturnFor(ctx, 'export_vat', { periodStart: '2026-01-01', periodEnd: '2026-12-31' }));
  assert.deepEqual([year.basis, year.overSealed.map((s) => s.period), year.kept], ['computed', ['2026-Q1'], undefined]);
  assert.equal(must(vatReturnFor(ctx, 'export_vat', Q2)).overSealed, undefined);
});

test('a kept row whose months lost their seal is not shown as filed, and a sealed span without a row says so', () => {
  const w = atelier();
  mark(w, '2026-Q1');
  cut(w, 'period_lock');
  w.store.db.exec("DELETE FROM period_lock WHERE period = '2026-03'");
  moveUnderneath(w);
  const lost = must(vatReturnFor(ctxOf(w), 'vat_paid', Q1));
  assert.deepEqual([lost.basis, lost.keptState, lost.payableMinor], ['computed', 'kept_without_seal', 0]);

  const bare = atelier();
  mark(bare, '2026-Q1');
  cut(bare, 'vat_return_kept');
  bare.store.db.exec('DELETE FROM vat_return_kept');
  const answer = must(vatReturnFor(ctxOf(bare), 'vat_paid', Q1));
  assert.deepEqual([answer.basis, answer.keptState, answer.overSealed.map((s) => [s.period, s.kept])], ['computed', 'sealed_without_kept', [['2026-01', false], ['2026-02', false], ['2026-03', false]]]);
});

test('two companies: one never sees what the other filed', () => {
  const a = atelier();
  const b = atelier({ ids: a.ids, store: a.store, name: 'Muster Zwei GmbH' });
  mark(a, '2026-Q1');
  const answer = must(vatReturnFor(ctxOf(b), 'vat_return', Q1));
  assert.deepEqual([answer.basis, answer.overSealed, answer.kept], ['computed', undefined, undefined]);
});

test('the mark repeated after the engine moved answers the way and the Ziffer 235 base of the kept row', () => {
  const w = atelier();
  const first = must(w.call('vat_mark_filed', { period: '2026-Q1', idempotencyKey: 'a' }));
  cut(w, 'vat_return_kept');
  w.store.db.exec('UPDATE vat_return_kept SET reductions_base_minor = 4711');
  const again = must(w.call('vat_mark_filed', { period: '2026-Q1', idempotencyKey: 'b' }, 'agent'));
  assert.deepEqual([first.reductionsBaseMinor, again.reductionsBaseMinor, again.reductionsLine], [0, 4711, first.reductionsLine]);
  assert.equal(w.store.db.prepare('SELECT COUNT(*) AS n FROM vat_return_kept').get().n, 1);
});

test('12d. figures first kept after a repair of the computation are told once, in the checks of the next open period; at revision 0 never', () => {
  const w = atelier();
  mark(w, '2026-Q1');
  const notices = (days) => must(w.call('vat_period_checks', days)).keptNotices.map((n) => [n.period, n.returnRevision]);
  cut(w, 'vat_return_kept');
  w.store.db.exec("UPDATE vat_return_kept SET origin = 'upgrade'");
  assert.deepEqual(notices(Q2), []);
  w.store.db.exec('UPDATE vat_return_kept SET return_revision = 2');
  assert.deepEqual(notices(Q2), [['2026-Q1', 2]]);
  assert.deepEqual([notices(Q1), notices({ periodStart: '2026-07-01', periodEnd: '2026-09-30' })], [[], []]);
  w.store.db.exec("UPDATE vat_return_kept SET origin = 'filed'");
  assert.deepEqual(notices(Q2), []);
});

test('reading writes nothing', () => {
  const w = atelier();
  mark(w, '2026-Q1');
  const count = () => ['vat_return_kept', 'journal_entry', 'journal_line', 'audit_log', 'period_lock'].map((t) => w.store.db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n);
  const before = count();
  for (const reader of Object.keys(RETURN_READERS)) vatReturnFor(ctxOf(w), reader, Q1);
  assert.deepEqual(count(), before);
});
