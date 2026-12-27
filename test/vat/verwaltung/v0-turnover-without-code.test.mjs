// @ts-nocheck
/**
 * V4 of the VAT benchmark (US-A07.28, 26.12.2026): turnover booked without a MWST code is in no Ziffer, and nothing in
 * the period checks said so. What must hold: `vat_period_checks` names it with its sum and its bookings, a coded
 * booking is not in it (the word `none` on a line is no code, so it is), a booking taken back in the period is not in it, a book that is
 * not liable has none, the read changes nothing and refuses nothing, and another company in the same database is not
 * counted. Invented book.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../../dist/api/registry.js';
import { fixedClock } from '../../../dist/core/clock.js';
import { freshDeps, mintWorkspace } from '../../api/support.mjs';

let n = 0;
const key = () => `v0-${(n += 1)}`;
const Q2 = { periodStart: '2026-04-01', periodEnd: '2026-06-30' };

function book({ deps = freshDeps(), name = 'Schreinerei Auwald GmbH', liable = true } = {}) {
  deps.actor = 'studio';
  deps.clock = fixedClock('2026-06-10T09:00:00.000Z');
  const b = { deps };
  b.workspaceId = mintWorkspace(deps, name, key()).workspaceId;
  b.run = (verb, input = {}) => getAction(verb).run(deps, { workspaceId: b.workspaceId, idempotencyKey: key(), ...input });
  b.must = (verb, input) => {
    const r = b.run(verb, input);
    assert.equal(r.ok, true, `${verb}: ${JSON.stringify(r).slice(0, 400)}`);
    return r;
  };
  if (liable) b.must('vat_configure', { method: 'effektiv', timing: 'soll', registered: true });
  const accounts = b.must('list_accounts').accounts;
  const acc = (number) => accounts.find((a) => a.number === number).id;
  b.post = (date, lines, description = 'Beispiel') =>
    b.must('post_entry', {
      date,
      description,
      source: 'manual',
      lines: lines.map(([a, minor, code]) => ({
        account: acc(a),
        ...(minor > 0 ? { debit: minor } : { credit: -minor }),
        ...(code ? { taxCode: code } : {}),
      })),
    });
  b.acc = acc;
  b.checks = () => b.must('vat_period_checks', Q2);
  b.ziffer = (code) => b.must('vat_return', Q2).lines.find((l) => l.code === code)?.baseMinor ?? 0;
  return b;
}

test('turnover without a code is named with its sum and its bookings, and Ziffer 200 is short by exactly that sum', () => {
  const b = book();
  // «none» on a line stores no code: by the one judge income always asks, a code without tax is its answer.
  const z = b.post('2026-05-18', [['1020', 70_000], ['3200', -70_000, 'none']], 'Schadenersatz');
  b.post('2026-05-19', [['1020', 50_000], ['3200', -50_000, 'EXPORT0']], 'Export');
  const a = b.post('2026-05-20', [['1020', 30_000], ['3200', -30_000]], 'Tisch');
  const c = b.post('2026-06-02', [['1020', 12_500], ['3400', -12_500]], 'Montage');
  const t = b.checks().turnoverWithoutCode;
  assert.equal(t.sumMinor, 112_500);
  assert.equal(t.total, 3);
  assert.deepEqual(
    t.rows.map((r) => [r.id, r.date, r.amountMinor]),
    [
      [z.entryId ?? z.entry.id, '2026-05-18', 70_000],
      [a.entryId ?? a.entry.id, '2026-05-20', 30_000],
      [c.entryId ?? c.entry.id, '2026-06-02', 12_500],
    ],
  );
  // The return itself is not touched: only the coded 500.00 is in Ziffer 200, booked turnover is 1'625.00.
  assert.equal(b.ziffer('200'), 50_000);
  assert.equal(b.ziffer('200') + t.sumMinor, 162_500);
});

test('none when every turnover booking has a code', () => {
  const b = book();
  b.post('2026-05-18', [['1020', 70_000], ['3200', -70_000, 'EXPORT0']]);
  b.post('2026-05-19', [['1020', 50_000], ['3200', -50_000, 'EXPORT0']]);
  assert.equal(b.checks().turnoverWithoutCode, null);
});

test('only the lines without a code count in a booking that has both', () => {
  const b = book();
  b.post('2026-05-20', [['1020', 80_000], ['3200', -50_000, 'EXPORT0'], ['3200', -30_000]]);
  const t = b.checks().turnoverWithoutCode;
  assert.equal(t.sumMinor, 30_000);
  assert.equal(t.rows[0].amountMinor, 30_000);
});

test('a booking outside the period is not counted', () => {
  const b = book();
  b.post('2026-03-31', [['1020', 30_000], ['3200', -30_000]]);
  b.post('2026-07-01', [['1020', 30_000], ['3200', -30_000]]);
  assert.equal(b.checks().turnoverWithoutCode, null);
});

test('a booking taken back inside the period is not named', () => {
  const b = book();
  const e = b.post('2026-05-20', [['1020', 30_000], ['3200', -30_000]]);
  b.must('reverse_entry', { entryId: e.entryId ?? e.entry.id, date: '2026-05-21' });
  assert.equal(b.checks().turnoverWithoutCode, null);
});

test('a book that is not liable is asked nothing: the judge has no question and the checks have no period', () => {
  const b = book({ liable: false });
  b.post('2026-05-20', [['1020', 30_000], ['3200', -30_000]]);
  assert.equal(b.run('vat_period_checks', Q2).error, 'needs_vat_config');
  assert.ok(!JSON.stringify(b.must('detect_anomalies', {})).includes('missing_tax_code'));
});

test('the row agrees with detect_anomalies: the same bookings', () => {
  const b = book();
  b.post('2026-05-20', [['1020', 30_000], ['3200', -30_000]]);
  b.post('2026-06-02', [['1020', 12_500], ['3400', -12_500]]);
  const named = JSON.stringify(b.must('detect_anomalies', {}));
  for (const r of b.checks().turnoverWithoutCode.rows) assert.ok(named.includes(r.id), `detect_anomalies names ${r.id}`);
});

test('the read writes nothing and refuses nothing', () => {
  const b = book();
  b.post('2026-05-20', [['1020', 30_000], ['3200', -30_000]]);
  const count = () => b.deps.store.db.prepare('SELECT (SELECT COUNT(*) FROM journal_entry) + (SELECT COUNT(*) FROM journal_line) AS n').get().n;
  const before = count();
  b.checks();
  b.checks();
  assert.equal(count(), before);
  // A further booking without a code still goes through: the row warns, it never blocks.
  b.post('2026-05-21', [['1020', 10_000], ['3200', -10_000]]);
  assert.equal(b.checks().turnoverWithoutCode.sumMinor, 40_000);
});

test('another company in the same database is not counted (§H-TENANT)', () => {
  const deps = freshDeps();
  const one = book({ deps });
  const two = book({ deps, name: 'Atelier Lindenhof GmbH' });
  one.post('2026-05-20', [['1020', 30_000], ['3200', -30_000]]);
  two.post('2026-05-20', [['1020', 99_900], ['3200', -99_900]]);
  assert.equal(one.checks().turnoverWithoutCode.sumMinor, 30_000);
  assert.equal(two.checks().turnoverWithoutCode.sumMinor, 99_900);
});

test('a credit note without a code counts negative', () => {
  const b = book();
  b.post('2026-05-20', [['1020', 50_000], ['3200', -50_000]]);
  b.post('2026-05-22', [['3200', 20_000], ['1020', -20_000]]);
  const t = b.checks().turnoverWithoutCode;
  assert.equal(t.sumMinor, 30_000);
  assert.deepEqual(t.rows.map((r) => r.amountMinor), [50_000, -20_000]);
});

test('a booking taken back after the end of the period is still named: the return of the period lacks it', () => {
  const b = book();
  const e = b.post('2026-05-20', [['1020', 30_000], ['3200', -30_000]]);
  b.must('reverse_entry', { entryId: e.entryId ?? e.entry.id, date: '2026-07-03' });
  assert.equal(b.checks().turnoverWithoutCode.sumMinor, 30_000);
});

test('a cost without a code alone makes no row', () => {
  const b = book();
  b.post('2026-05-20', [['6500', 4_000], ['1020', -4_000]]);
  assert.equal(b.checks().turnoverWithoutCode, null);
});

test('sum and total count every booking, rows hold one page, and no booking is lost past 500', () => {
  const b = book();
  let sum = 0;
  for (let i = 1; i <= 503; i += 1) {
    b.post(i % 2 === 0 ? '2026-05-20' : '2026-04-07', [['1020', 1_000 + i], ['3200', -(1_000 + i)]]);
    sum += 1_000 + i;
  }
  const t = b.checks().turnoverWithoutCode;
  assert.equal(t.total, 503);
  assert.equal(t.sumMinor, sum);
  assert.equal(t.rows.length, 200);
  assert.ok(t.rows.every((r, i) => i === 0 || t.rows[i - 1].date <= r.date), 'rows in the order of their day');
  assert.ok(t.rows.reduce((n, r) => n + r.amountMinor, 0) < sum);
});

test('a booking in another currency counts in the currency of the books', () => {
  const b = book();
  b.must('post_entry', { date: '2026-05-20', source: 'manual', description: 'Tisch', currency: 'EUR', fxRate: '0.95', lines: [{ account: b.acc('1020'), debit: 10_000 }, { account: b.acc('3200'), credit: 10_000 }] });
  assert.equal(b.checks().turnoverWithoutCode.sumMinor, 9_500);
});

test('the way out: taken back inside the period and booked again with a code, the row is gone and Ziffer 200 holds it', () => {
  const b = book();
  const e = b.post('2026-05-20', [['1020', 30_000], ['3200', -30_000]]);
  b.must('reverse_entry', { entryId: e.entryId ?? e.entry.id, date: '2026-06-30' });
  b.post('2026-05-20', [['1020', 30_000], ['3200', -30_000, 'EXPORT0']]);
  assert.equal(b.checks().turnoverWithoutCode, null);
  assert.equal(b.ziffer('200'), 30_000);
});

test('a move between two activities with a code on one side only is named, with the whole sum of the side without a code', () => {
  // Found by the V5 check (26.12.2026): the move takes the turnover and the tax out of the return, and the side it lands
  // on is in no Ziffer.
  const b = book();
  b.post('2026-05-20', [['1020', 108_100], ['3400', -100_000, 'UST81'], ['2200', -8_100]], 'Montage');
  assert.equal(b.checks().turnoverWithoutCode, null);
  assert.equal(b.ziffer('200'), 100_000);
  b.post('2026-05-25', [['3400', 100_000, 'UST81'], ['2200', 8_100], ['3200', -108_100]], 'Umbuchung');
  assert.equal(b.ziffer('200'), 0);
  const t = b.checks().turnoverWithoutCode;
  assert.equal(t.total, 1);
  assert.equal(t.sumMinor, 108_100);
  assert.equal(t.rows[0].description, 'Umbuchung');
});
