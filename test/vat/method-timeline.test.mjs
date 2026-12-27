/**
 * A05 US-A05.9: the days a change of the VAT method moves (`methodTimeline.ts`), against a plain calculation that asks every day by
 * itself. Random histories of methods, approvals, grants, dated changes and corrections; invented rates, no book.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { OPEN_FROM_THE_START as START, approvalFingerprint, nextDay, previousDay } from '../../dist/core/vat/saldoGenerations.js';
import { lastGovernedDay, layApprovals, layMethod, replacedApprovals, replacedMethods, saldoIsOpen } from '../../dist/core/vat/methodTimeline.js';

/** The days that are asked: the start of time, both sides of every boundary a history can have, and the far end. */
const FIRSTS = [2025, 2026, 2027, 2028].flatMap((y) => ['01-01', '04-01', '07-01', '10-01'].map((d) => `${y}-${d}`));
const DAYS = [START, ...FIRSTS.flatMap((d) => [previousDay(d), d]), '2030-06-15', '9999-12-31'];
const on = (spans, d) => spans.filter((s) => s.validFrom <= d && (s.validTo ?? '9999-12-31') >= d);
const terms = (rateBp) => ({ rates: [{ rateBp }], activities: [] });
const rateOn = (approvals, d) => on(approvals, d)[0]?.rates[0].rateBp ?? null;
const said = (e) => `${e.method} ${e.timing} ${e.registered ?? true}`;

function random(seed) {
  let s = seed;
  return (n) => {
    s = (s * 1103515245 + 12345) % 2147483648;
    return Math.floor((s / 2147483648) * n);
  };
}

/** Every day by itself: what stands on it after the statement. */
function plain(eras, approvals, day, to, statement) {
  const wasSaldo = (d) => on(eras, d)[0].method === 'saldo';
  const governed = (d) => wasSaldo(d) && rateOn(approvals, d) !== null;
  const lastGoverned = DAYS.filter(governed).pop() ?? null;
  const open = eras[eras.length - 1].method === 'saldo' && approvals.some((a) => a.validTo === null);
  // Said again without a new day and with the rates approved last: that is no new approval, the record stands.
  const asRecorded = statement !== null && !statement.dated && approvals.length > 0 && approvalFingerprint(approvals[approvals.length - 1]) === approvalFingerprint(statement.terms);
  return DAYS.map((d) => {
    const era = d < day ? said(on(eras, d)[0]) : said(to);
    if (!era.startsWith('saldo')) return { d, era };
    if (d < day || governed(d)) return { d, era, rate: rateOn(approvals, d) };
    if (statement !== null && !open && !asRecorded && (lastGoverned === null || d > lastGoverned)) return { d, era, rate: statement.terms.rates[0].rateBp };
    // A day that never was Saldo, before one that was: the approval on record that day, else the one before it, else the one after it.
    const before = approvals.filter((a) => a.validFrom <= d).pop();
    const after = approvals.find((a) => a.validFrom > d);
    return { d, era, rate: (before ?? after)?.rates[0].rateBp ?? null };
  });
}

function judge(eras, approvals, label) {
  for (const d of DAYS) {
    assert.equal(on(eras, d).length, 1, `${label}: ${d} has ${on(eras, d).length} methods`);
    assert.ok(on(approvals, d).length <= 1, `${label}: ${d} has ${on(approvals, d).length} approvals`);
  }
  for (const spans of [eras, approvals]) {
    for (const s of spans) assert.ok(s.validTo === null || s.validTo >= s.validFrom, `${label}: ${s.validFrom} ends on ${s.validTo}`);
    assert.deepEqual(spans.map((s) => s.validFrom), [...new Set(spans.map((s) => s.validFrom))].sort(), `${label}: in order, no day twice`);
  }
}

test('every day after a change is what the plain calculation says, over 3000 random histories', () => {
  let changes = 0;
  let saldoDays = 0;
  for (let seed = 1; seed <= 3000; seed += 1) {
    const r = random(seed);
    const method = () => ({ method: ['none', 'effektiv', 'saldo', 'saldo'][r(4)], timing: ['soll', 'ist'][r(2)], registered: true });
    let eras = [{ validFrom: START, validTo: null, ...method() }];
    let approvals = eras[0].method === 'saldo' ? [{ validFrom: START, validTo: null, ...terms(620) }] : [];
    for (let step = 0; step < 6; step += 1) {
      const openFrom = eras[eras.length - 1].validFrom;
      const label = `seed ${seed} step ${step}`;
      // A new grant while Saldo is open, as `saldoGrant` writes it.
      if (saldoIsOpen(eras, approvals) && r(3) === 0) {
        const from = FIRSTS[r(FIRSTS.length)];
        const open = approvals[approvals.length - 1];
        if (from > open.validFrom) approvals = [...approvals.slice(0, -1), { ...open, validTo: previousDay(from) }, { validFrom: from, validTo: null, ...terms([530, 370][r(2)]) }];
        judge(eras, approvals, label);
        continue;
      }
      const to = method();
      const dated = r(2) === 0;
      const later = FIRSTS.filter((d) => d > openFrom);
      if (dated && later.length === 0) continue;
      const day = dated ? later[r(later.length)] : eras[r(eras.length)].validFrom;
      const next = layMethod(eras, day, to);
      let after = approvals;
      let statement = null;
      if (to.method === 'saldo') {
        const last = approvals[approvals.length - 1];
        statement = { terms: r(2) === 0 && last !== undefined ? { rates: last.rates, activities: last.activities } : terms([620, 530, 450][r(3)]), dated };
        // While Saldo is open its terms are not the method's to change.
        const start = saldoIsOpen(eras, approvals) ? null : statement;
        after = layApprovals(eras, next, approvals, day, start);
      } else if (dated) {
        after = approvals.map((a) => (a.validTo === null && a.validFrom < day ? { ...a, validTo: previousDay(day) } : a));
      }
      judge(next, after, label);
      const now = DAYS.map((d) => ({ d, era: said(on(next, d)[0]), ...(on(next, d)[0].method === 'saldo' ? { rate: rateOn(after, d) } : {}) }));
      const expected = plain(eras, approvals, day, to, statement);
      assert.deepEqual(now, expected, `${label}: ${JSON.stringify({ eras, approvals, day, to, statement })}`);
      if (to.method === 'saldo') for (const x of now) if (x.d >= day) assert.notEqual(x.rate, null, `${label}: ${x.d} is Saldo without an approval`);
      // What is said to be replaced is exactly what no longer stands as it stood.
      for (const [was, is, gone, sameSpan] of [
        [eras, next, replacedMethods(eras, next), (a, b) => said(a) === said(b)],
        [approvals, after, replacedApprovals(approvals, after), (a, b) => approvalFingerprint(a) === approvalFingerprint(b)],
      ]) {
        for (const w of was) {
          const stands = DAYS.filter((d) => on([w], d).length > 0).every((d) => on(is, d).some((x) => sameSpan(x, w)));
          assert.equal(gone.includes(w), !stands, `${label}: ${w.validFrom} replaced ${!stands}`);
        }
      }
      changes += 1;
      saldoDays += now.filter((x) => x.rate !== undefined).length;
      eras = next;
      approvals = after;
    }
  }
  assert.ok(changes > 8000 && saldoDays > 50000, `${changes} changes, ${saldoDays} Saldo days: the histories are thin`);
});

test('the same statement a second time changes nothing', () => {
  for (let seed = 1; seed <= 300; seed += 1) {
    const r = random(seed);
    const eras = [{ validFrom: START, validTo: '2025-12-31', method: 'saldo', timing: 'soll', registered: true }, { validFrom: '2026-01-01', validTo: null, method: 'effektiv', timing: 'soll', registered: true }];
    const approvals = [{ validFrom: START, validTo: '2025-12-31', ...terms(620) }];
    const to = { method: 'saldo', timing: 'soll', registered: true };
    const day = ['2026-01-01', START, '2027-01-01'][r(3)];
    const statement = { terms: terms([620, 530][r(2)]), dated: day === '2027-01-01' };
    const next = layMethod(eras, day, to);
    const after = layApprovals(eras, next, approvals, day, statement);
    assert.deepEqual(layMethod(next, day, to), next);
    assert.deepEqual(layApprovals(next, next, after, day, null), after);
    assert.equal(saldoIsOpen(next, after), true);
    assert.equal(lastGovernedDay(next, after), '9999-12-31');
  }
});

test('a method said again is one stretch with the one before it', () => {
  const s = { method: 'saldo', timing: 'soll', registered: true };
  const eras = [{ validFrom: START, validTo: '2025-12-31', ...s, registered: null }, { validFrom: '2026-01-01', validTo: null, method: 'effektiv', timing: 'soll', registered: true }];
  assert.deepEqual(layMethod(eras, '2026-01-01', s), [{ validFrom: START, validTo: null, ...s }]);
  assert.equal(nextDay('2025-12-31'), '2026-01-01');
  // Not registered is another statement, so it never runs together with a registered stretch.
  assert.equal(layMethod(eras, '2026-01-01', { ...s, registered: false }).length, 2);
});
