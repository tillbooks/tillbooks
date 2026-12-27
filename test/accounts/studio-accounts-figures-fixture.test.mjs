/**
 * The Konten page's figures (audit point accounts-2): the recording the Studio suite renders IS the engine's answer,
 * and the world behind it holds every case the page could get wrong. `Accounts.figures.test.tsx` holds the page
 * against it.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { liveAccountsFigures, WINDOW } from './studio-accounts-figures-world.mjs';

const FIXTURE = JSON.parse(readFileSync(new URL('../../app/src/surfaces/Accounts/accounts-figures.fixture.json', import.meta.url), 'utf8'));

test('the recording is the live answer, value for value', () => {
  assert.deepEqual(FIXTURE, JSON.parse(JSON.stringify(liveAccountsFigures())), 're-run capture-studio-accounts-figures.mjs');
});

test('the engine figures are the sums of the posted lines, and the world holds the awkward cases', () => {
  const { trial, ledgers, journal, accounts } = FIXTURE;
  // D331: what an account of the Erfolgsrechnung holds from an open year before stands on the one line of `priorYears`.
  let prior = 0;
  const byNumber = (n) => trial.rows.find((row) => row.account.number === n);
  for (const row of trial.rows) {
    const lines = journal.filter((l) => l.accountId === row.account.id && l.date <= WINDOW.periodEnd);
    const sum = (list, key) => list.reduce((n, l) => n + l[key], 0);
    const year = lines.filter((l) => l.date >= WINDOW.periodStart);
    const before = lines.filter((l) => l.date < WINDOW.periodStart);
    const held = sum(before, 'debitMinor') - sum(before, 'creditMinor');
    const ofResult = /^[3-9]/.test(row.account.number);
    assert.equal(row.openingMinor, ofResult ? 0 : held, row.account.number);
    if (ofResult) assert.equal(ledgers[row.account.id].priorYearsMinor ?? 0, held, row.account.number);
    assert.equal(row.debitMinor, sum(year, 'debitMinor'), row.account.number);
    assert.equal(row.creditMinor, sum(year, 'creditMinor'), row.account.number);
    assert.equal(row.closingMinor, sum(lines, 'debitMinor') - sum(lines, 'creditMinor') - (ofResult ? held : 0), row.account.number);
    assert.equal(ledgers[row.account.id].closingMinor, row.closingMinor, row.account.number);
    assert.equal(ledgers[row.account.id].lines.length, year.length, row.account.number);
  }
  for (const line of journal) {
    if (line.date < WINDOW.periodStart && /^[3-9]/.test(accounts.find((a) => a.id === line.accountId).number)) prior += line.debitMinor - line.creditMinor;
  }
  assert.notEqual(prior, 0, 'the world holds an open year before');
  assert.deepEqual([trial.priorYears.openingMinor, trial.priorYears.closingMinor], [prior, prior]);
  assert.ok(byNumber('1020').openingMinor !== 0 && ledgers[byNumber('1020').account.id].lines.length > 10);
  assert.ok(accounts.find((a) => a.number === '1000').archived && byNumber('1000').closingMinor !== 0);
  assert.ok(journal.some((l) => l.date > WINDOW.periodEnd), 'an entry after today exists and is left out');
  assert.notEqual(byNumber('4200').debitMinor, 33333, 'the EUR entry stands in francs');
});
