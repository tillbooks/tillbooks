/**
 * One clearing-day calendar (13.12.2026). The liquidity plan (A40) proposes execution dates on SIC clearing
 * days and the payment run (A18, D237) accepts a run on SIC (CHF) or TARGET2 (EUR) banking days. They used to
 * keep two copies of the SIC closing days, and the copies disagreed on 1 May (SIX SIC closes, the run's list
 * did not). Now `src/core/banking/bankingCalendar.ts` is the one list and `src/core/liquidity/calendar.ts`
 * reads it. These tests fail if the two readers ever disagree on a day again, or if a copy comes back.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

import { closingDays, isBankingDay, easterSunday as runEaster } from '../../dist/core/banking/bankingCalendar.js';
import { isClearingDay, sicHolidays, easterSunday as planEaster } from '../../dist/core/liquidity/calendar.js';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));

function* everyDay(fromYear, toYear) {
  for (let t = Date.UTC(fromYear, 0, 1); t <= Date.UTC(toYear, 11, 31); t += 86_400_000) yield new Date(t).toISOString().slice(0, 10);
}

test('the plan\'s clearing day and the run\'s SIC banking day agree on every day from 2000 to 2100', () => {
  const differ = [];
  for (const day of everyDay(2000, 2100)) {
    if (isClearingDay(day) !== isBankingDay('SIC', day)) differ.push(day);
  }
  assert.deepEqual(differ, []);
});

test('every TARGET2 closing day is a SIC closing day, so a plan date is a banking day for a EUR run too', () => {
  const missing = [];
  for (let year = 2000; year <= 2100; year += 1) {
    for (const day of closingDays('TARGET2', year)) if (!closingDays('SIC', year).has(day)) missing.push(day);
  }
  assert.deepEqual(missing, []);
  for (const day of everyDay(2025, 2030)) {
    if (isClearingDay(day)) assert.equal(isBankingDay('TARGET2', day), true, day);
  }
});

test('the SIX SIC facts: 1 May, Ascension and Whit Monday closed; 24 and 31 December open; one Easter', () => {
  for (const day of ['2026-01-01', '2026-01-02', '2026-04-03', '2026-04-06', '2026-05-01', '2026-05-14', '2026-05-25', '2026-08-01', '2026-12-25', '2026-12-26', '2028-05-01']) {
    assert.equal(isBankingDay('SIC', day), false, `SIC closes ${day}`);
  }
  for (const day of ['2026-12-24', '2026-12-31', '2026-04-30', '2026-05-04']) assert.equal(isBankingDay('SIC', day), true, `SIC processes ${day}`);
  // Ascension and Whit Monday close SIC, not TARGET2.
  assert.equal(isBankingDay('TARGET2', '2026-05-14'), true);
  assert.equal(isBankingDay('TARGET2', '2026-05-25'), true);
  assert.equal(planEaster, runEaster, 'one Easter computus, re-exported');
  assert.equal(runEaster(2026), '2026-04-05');
  assert.equal(sicHolidays(2026).has('2026-05-01'), true);
});

test('structurally: the liquidity calendar keeps no closing-day list or Easter computus of its own', () => {
  const src = readFileSync(join(ROOT, 'src/core/liquidity/calendar.ts'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
  assert.match(src, /closingDays\('SIC', year\)/, 'sicHolidays reads the run\'s calendar');
  assert.doesNotMatch(src, /-0[1-9]-\d\d`|-1[0-2]-\d\d`/, 'no dated closing day written here');
  assert.doesNotMatch(src, /% 19|Math\.floor\(\(h \+ l/, 'no second Easter computus');
});
