// @ts-check
/**
 * D334 point 10 (G22 §11.6): the year's steps Abgrenzungen, Rückstellungen and Steuerrückstellung read the whole year.
 * They used to read its last day alone, so a year with drafts of June and of the 15.12. said «vollständig» while its close
 * refused over them. Every company and figure is invented.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { handleRest } from '../../dist/api/rest.js';
import { book as openBook } from '../support/year-end-book.mjs';

/** The answers are read by name, so a book is untyped here. @typedef {any} Book */
const book = /** @type {(options: any) => Book} */ (openBook);

/** @type {any[]} */
const YEARS = [
  { name: 'calendar year', fiscalYearStart: undefined, first: '2026-01-01', last: '2026-12-31', inside: ['2026-06-30', '2026-12-15'], after: '2027-01-31', before: '2025-12-31', longBefore: '2025-06-30' },
  { name: 'year from April', fiscalYearStart: '04-01', first: '2026-04-01', last: '2027-03-31', inside: ['2026-06-30', '2027-03-15'], after: '2027-04-30', before: '2026-03-31', longBefore: '2025-06-30' },
];
const CLOSING = '2027-05-15';

/** @param {any} y @param {any} [more] */
function world(y, more = {}) {
  const b = book({ at: y.last, ...(y.fiscalYearStart === undefined ? {} : { fiscalYearStart: y.fiscalYearStart }), ...more });
  b.post(y.first, '1020', '3200', 1000);
  return b;
}
const accrual = (/** @type {Book} */ b, /** @type {string} */ periodEnd) =>
  b.must('accrual_create', { kind: 'accrued_expense', periodEnd, amountMinor: 5000, contraAccount: '6500', description: 'Strom' }).accrual;
const provision = (/** @type {Book} */ b, /** @type {string} */ periodEnd, reason = 'garantie') =>
  b.must('provision_create', { reason, periodEnd, amountMinor: 30_000, provisionAccount: '2600', expenseAccount: reason === 'steuern' ? '8900' : '6500', description: 'Muster' }).provision;
const bookAccrual = (/** @type {Book} */ b, /** @type {any} */ a) => b.must('accrual_post', { accrualId: a.id, seen: a.fingerprint });
const bookProvision = (/** @type {Book} */ b, /** @type {any} */ p) => b.must('provision_post', { provisionId: p.id, seen: p.fingerprint });
const step = (/** @type {Book} */ b, /** @type {string} */ id) => b.must('closing_get', { period: '2026' }).steps.find((/** @type {any} */ s) => s.stepId === id);
const says = (/** @type {any} */ s) => [s.state, s.code, s.count, s.detail.waiting];
/** Start the year's checklist and answer one of its questions as a person. */
function answer(/** @type {Book} */ b, /** @type {Record<string, string>} */ answers) {
  const { runId } = b.must('checklist_start', { templateId: 'year_close', period: '2026' });
  for (const [itemId, ref] of Object.entries(answers)) b.must('checklist_item_complete', { runId, itemId, evidence: { kind: 'choice', ref } });
  return runId;
}

for (const y of YEARS) {
  test(`one booked on the last day does not hide the drafts of the year: ${y.name}`, () => {
    const b = world(y);
    const [june, late] = y.inside;
    const done = [accrual(b, y.last), provision(b, y.last)];
    const drafts = [accrual(b, june), accrual(b, late), accrual(b, june)];
    const waitingProvision = provision(b, late);
    for (const outside of [y.after, y.longBefore]) {
      accrual(b, outside);
      provision(b, outside);
    }
    b.goTo(CLOSING);
    answer(b, { accruals_needed: 'yes', provisions_needed: 'yes' });
    bookAccrual(b, done[0]);
    bookProvision(b, done[1]);
    assert.deepEqual(says(step(b, 'accruals')), ['open', 'drafts', 3, [{ dated: june, count: 2 }, { dated: late, count: 1 }]]);
    assert.deepEqual(says(step(b, 'provisions')), ['open', 'drafts', 1, [{ dated: late, count: 1 }]]);
    assert.equal(step(b, 'accruals').by, null);
    // The page's list on the left counts the same steps.
    const { openSteps, phase, steps } = b.must('closing_get', { period: '2026' });
    assert.equal(openSteps, steps.filter((/** @type {any} */ s) => s.state === 'open').length);
    assert.equal(b.must('closing_overview', { year: '2026' }).summary.openSteps, openSteps);
    assert.equal(phase, 'open');
    // Booked or dropped, the last one settles the step.
    for (const d of drafts.slice(1)) b.must('accrual_discard', { accrualId: d.id });
    assert.deepEqual(says(step(b, 'accruals')), ['open', 'drafts', 1, [{ dated: june, count: 1 }]]);
    bookAccrual(b, drafts[0]);
    b.must('provision_discard', { provisionId: waitingProvision.id });
    assert.deepEqual([step(b, 'accruals').state, step(b, 'accruals').code], ['done', 'complete']);
    assert.deepEqual([step(b, 'provisions').state, step(b, 'provisions').code], ['done', 'complete']);
  });

  test(`a person's «Nein» stays, does not hide a draft, and settles the step again: ${y.name}`, () => {
    const b = world(y);
    const a = accrual(b, y.inside[0]);
    const p = provision(b, y.inside[1]);
    b.goTo(CLOSING);
    const runId = answer(b, { accruals_needed: 'no', provisions_needed: 'no' });
    assert.deepEqual(says(step(b, 'accruals')), ['open', 'drafts', 1, [{ dated: y.inside[0], count: 1 }]]);
    assert.deepEqual(says(step(b, 'provisions')), ['open', 'drafts', 1, [{ dated: y.inside[1], count: 1 }]]);
    const item = (/** @type {string} */ id) => b.must('checklist_get', { runId }).items.find((/** @type {any} */ i) => i.itemId === id);
    assert.deepEqual([item('accruals_needed').status, item('accruals_needed').choice], ['done', { optionId: 'no', source: 'human' }]);
    b.must('accrual_discard', { accrualId: a.id });
    b.must('provision_discard', { provisionId: p.id });
    for (const id of ['accruals', 'provisions']) {
      const s = step(b, id);
      assert.deepEqual([s.state, s.code, s.by.kind, s.at.slice(0, 10)], ['done', 'complete', 'studio', CLOSING], id);
    }
  });

  test(`the step and the seal read the same days: ${y.name}`, () => {
    // The accrual of the year before is booked back on this year's first day, so it holds this year.
    const b = world(y);
    accrual(b, y.last);
    accrual(b, y.before);
    b.goTo(CLOSING);
    assert.deepEqual(says(step(b, 'accruals')), ['open', 'drafts', 2, [{ dated: y.before, count: 1 }, { dated: y.last, count: 1 }]]);
    const [kind] = b.call('close_year', { year: '2026' }).kinds;
    assert.deepEqual([kind.kind, kind.count, kind.dated], ['accrual', 2, y.before]);
  });
}

test('without a checklist and without an answer a draft is named all the same, and a year that still runs waits', () => {
  const b = world(YEARS[0]);
  accrual(b, '2026-06-30');
  assert.deepEqual([step(b, 'accruals').state, step(b, 'accruals').code], ['waiting', 'period_running']);
  b.goTo(CLOSING);
  assert.deepEqual(says(step(b, 'accruals')), ['open', 'drafts', 1, [{ dated: '2026-06-30', count: 1 }]]);
});

test('a short first year: the books begin in October, a draft of November counts', () => {
  const b = book({ at: '2026-10-05' });
  b.post('2026-10-05', '1020', '3200', 1000);
  const last = accrual(b, '2026-12-31');
  accrual(b, '2026-11-30');
  b.goTo(CLOSING);
  answer(b, { accruals_needed: 'yes' });
  bookAccrual(b, last);
  assert.deepEqual(says(step(b, 'accruals')), ['open', 'drafts', 1, [{ dated: '2026-11-30', count: 1 }]]);
});

test('a provision for tax counts at Steuerrückstellung, every other one at Rückstellungen: no draft twice', () => {
  const b = world(YEARS[0]);
  provision(b, '2026-09-30', 'steuern');
  b.goTo(CLOSING);
  assert.deepEqual(says(step(b, 'tax')), ['open', 'drafts', 1, [{ dated: '2026-09-30', count: 1 }]]);
  assert.notEqual(step(b, 'provisions').code, 'drafts');
  provision(b, '2026-06-30');
  assert.equal(step(b, 'tax').count, 1);
  assert.equal(step(b, 'provisions').count, 1);
});

test('a question set to «Nicht zutreffend» does not hide a draft either', () => {
  const b = world(YEARS[0]);
  const a = accrual(b, '2026-06-30');
  b.goTo(CLOSING);
  const { runId } = b.must('checklist_start', { templateId: 'year_close', period: '2026' });
  for (const itemId of ['accruals_needed', 'accruals_preview', 'accruals_posted', 'accruals_reversed_next_year']) b.must('checklist_item_skip', { runId, itemId, reason: 'Muster' });
  assert.equal(step(b, 'accruals').code, 'drafts');
  b.must('accrual_discard', { accrualId: a.id });
  assert.deepEqual([step(b, 'accruals').state, step(b, 'accruals').code], ['not_needed', 'not_applicable']);
});

test('a sealed year keeps its result, also one closed over its drafts', () => {
  const b = world(YEARS[0]);
  const last = accrual(b, '2026-12-31');
  accrual(b, '2026-06-30');
  provision(b, '2026-06-30');
  provision(b, '2026-06-30', 'steuern');
  b.goTo(CLOSING);
  bookAccrual(b, last);
  b.must('settings_set', { key: 'closing.year_open_drafts', value: 'allow', reason: 'Muster' });
  assert.equal(step(b, 'accruals').code, 'drafts', 'the setting decides the close, not what waits');
  b.must('close_year', { year: '2026' });
  for (const id of ['accruals', 'provisions', 'tax']) {
    assert.notEqual(step(b, id).code, 'drafts', id);
    assert.equal(step(b, id).detail.waiting, undefined, id);
  }
});

test('§H-TENANT: the drafts of a company beside it change no step, and an agent reads the same', () => {
  const b = world(YEARS[0]);
  const other = world(YEARS[0], { beside: b });
  accrual(other, '2026-06-30');
  provision(other, '2026-06-30', 'steuern');
  provision(b, '2026-06-30');
  b.goTo(CLOSING);
  assert.notEqual(step(b, 'accruals').code, 'drafts');
  assert.notEqual(step(b, 'tax').code, 'drafts');
  const seen = handleRest('closing_get', { workspaceId: b.workspaceId, period: '2026' }, { ...b.deps, actor: 'agent' }).body;
  assert.equal((/** @type {any} */ (seen)).steps.find((/** @type {any} */ s) => s.stepId === 'provisions').count, 1);
});

test('the first draft of the year is named first, whatever order the file hands the rows out in', () => {
  const b = world(YEARS[0]);
  for (const day of ['2026-09-30', '2026-02-28', '2026-12-15', '2025-12-31', '2026-06-30']) accrual(b, day);
  b.goTo(CLOSING);
  const days = ['2025-12-31', '2026-02-28', '2026-06-30', '2026-09-30', '2026-12-15'];
  // SQLite's own switch for finding a reader that leans on an order it never asked for.
  for (const reversed of [0, 1]) {
    b.db.pragma(`reverse_unordered_selects = ${reversed}`);
    assert.deepEqual(step(b, 'accruals').detail.waiting, days.map((dated) => ({ dated, count: 1 })), `reversed ${reversed}`);
    const [kind] = b.call('close_year', { year: '2026' }).kinds;
    assert.deepEqual([kind.oldest, kind.dated], ['2026-01-01', '2025-12-31'], `reversed ${reversed}`);
  }
});
