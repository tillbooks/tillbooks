/**
 * D328 (A03 US-A03.3, A07): nothing is sealed before it is over, a later year not before an earlier one with bookings,
 * and a closing entry is never reversed. The first two tests are the benchmark's rows `year-early` and
 * `year-close-storno` (23.12.2026); every figure is invented.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { book, c } from '../support/year-end-book.mjs';
import { reverseEntry, reverseOwnedEntry } from '../../dist/core/ledger/reverseEntry.js';
import { postEntry } from '../../dist/core/ledger/postEntry.js';
import { hardCloseYear } from '../../dist/core/ledger/yearClose.js';
import { handleRest } from '../../dist/api/rest.js';

const pick = (r, ...keys) => Object.fromEntries(keys.map((k) => [k, r[k]]));
const trade = (b, year, income = 10000, cost = 2000) => {
  b.post(`${year}-06-10`, '1100', '3400', income);
  b.post(`${year}-06-20`, '6000', '1020', cost);
};
const sealed = (b) => b.must('list_period_locks').locks.map((l) => l.period);

test('a running year and a year that has not begun are refused with their last day, and nothing is written', () => {
  const b = book({ at: '2026-12-23' });
  trade(b, 2026);
  const before = b.journal();
  for (const year of ['2026', '2027']) {
    assert.deepEqual(pick(b.call('close_year', { year }), 'ok', 'error', 'periodEnd', 'today'), { ok: false, error: 'period_not_ended', periodEnd: `${year}-12-31`, today: '2026-12-23' });
  }
  assert.equal(b.journal(), before);
  assert.deepEqual(sealed(b), []);
});

test('the last day itself still belongs to the year; the day after, the same key closes it (a refusal is not remembered)', () => {
  const b = book({ at: '2026-12-31' });
  trade(b, 2026);
  assert.equal(b.call('close_year', { year: '2026', idempotencyKey: 'k' }).error, 'period_not_ended');
  b.goTo('2027-01-01');
  const closed = b.must('close_year', { year: '2026', idempotencyKey: 'k' });
  assert.equal(closed.result, c(8000));
  const after = b.journal();
  assert.deepEqual(b.must('close_year', { year: '2026', idempotencyKey: 'k' }), closed);
  assert.equal(b.journal(), after);
});

test('the end comes from the year\'s own dates: a year from April to March', () => {
  const b = book({ at: '2027-03-31', fiscalYearStart: '04-01' });
  b.post('2026-06-10', '1100', '3400', 100);
  assert.deepEqual(pick(b.call('close_year', { year: '2026' }), 'error', 'periodEnd'), { error: 'period_not_ended', periodEnd: '2027-03-31' });
  b.goTo('2027-04-01');
  b.must('close_year', { year: '2026' });
});

test('a short first year, books from October, is sealed as soon as it is over', () => {
  const b = book({ at: '2027-01-02' });
  b.post('2026-10-15', '1100', '3400', 700);
  assert.equal(b.must('close_year', { year: '2026' }).result, c(700));
});

test('a later year waits for the earliest open year whose result still stands, which is named; an empty year is no obstacle', () => {
  const b = book({ at: '2030-02-15' });
  trade(b, 2026);
  // 2027 stays empty.
  trade(b, 2028);
  trade(b, 2029);
  const before = b.journal();
  assert.deepEqual(pick(b.call('close_year', { year: '2029' }), 'ok', 'error', 'openYear'), { ok: false, error: 'earlier_year_open', openYear: '2026' });
  assert.equal(b.journal(), before);
  b.must('close_year', { year: '2026' });
  assert.equal(b.call('close_year', { year: '2029' }).openYear, '2028');
  b.must('close_year', { year: '2028' });
  b.must('close_year', { year: '2029' });
  assert.equal(b.net('2979'), 0);
  assert.equal(-b.net('2970'), c(24000));
});

test('an earlier year counts by its own bounds when the year starts in April', () => {
  const b = book({ at: '2028-04-15', fiscalYearStart: '04-01' });
  b.post('2027-02-10', '1100', '3400', 100); // fiscal year 2026
  b.post('2027-05-10', '1100', '3400', 100);
  assert.equal(b.call('close_year', { year: '2027' }).openYear, '2026');
  b.must('close_year', { year: '2026' });
  b.must('close_year', { year: '2027' });
});

test('an opening balance dated in the year before, and a year imported closed, need no close of their own', () => {
  const b = book({ at: '2027-02-15' });
  b.post('2025-12-31', '1020', '2800', 20000);
  b.post('2025-12-31', '1100', '2970', 500);
  // 2024 as it came from the old software: booked and closed there, through 2970.
  b.post('2024-05-05', '1020', '3400', 900);
  b.post('2024-12-31', '3400', '2970', 900);
  trade(b, 2026);
  assert.equal(b.must('close_year', { year: '2026' }).result, c(8000));

  // A result on ONE account that another one offsets is still a result nobody carried.
  const z = book({ at: '2027-02-15' });
  z.post('2025-05-05', '6000', '3400', 900);
  trade(z, 2026);
  assert.equal(z.call('close_year', { year: '2026' }).openYear, '2025');
});

test('a draft in an earlier year and a manual hard lock on it: a draft is no booking, a lock is no close', () => {
  const b = book({ at: '2028-02-15' });
  trade(b, 2027);
  b.must('save_draft', b.entry('2026-05-05', '6000', '1020', 10));
  b.must('close_year', { year: '2027' });

  const other = book({ at: '2028-02-15' });
  trade(other, 2026);
  trade(other, 2027);
  other.must('lock_period', { period: '2026', kind: 'hard' });
  assert.equal(other.call('close_year', { year: '2027' }).openYear, '2026');
});

test('§H-TENANT: another company\'s open year does not hold this one back, and its seal does not count here', () => {
  const a = book({ at: '2028-02-15' });
  const z = book({ at: '2028-02-15', beside: a });
  trade(a, 2026);
  trade(z, 2027);
  z.must('close_year', { year: '2027' });
  z.must('close_year', { year: '2026' }); // empty here
  trade(a, 2027);
  assert.equal(a.call('close_year', { year: '2027' }).openYear, '2026');
});

test('a label the book never files is told to an agent as to a person, before and after its last day; no hint promises a mark', () => {
  for (const [method, wrong, right] of [['saldo', '2027-Q2', '2027-H1'], ['effektiv', '2027-H1', '2027-Q2']]) {
    const b = book({ at: '2027-05-15' });
    b.must('vat_seed_defaults');
    b.must('vat_configure', { method, timing: 'soll', registered: true, ...(method === 'saldo' ? { saldoRates: [{ rateBp: 620 }] } : {}) });
    let n = 0;
    const asAgent = (period) => handleRest('vat_mark_filed', { workspaceId: b.workspaceId, period, idempotencyKey: `agent-${n++}` }, { ...b.deps, actor: 'agent' }).body;
    const waiting = () => b.db.prepare('SELECT COUNT(*) AS n FROM agent_action WHERE workspace_id = ?').get(b.workspaceId).n;
    const running = asAgent(right);
    assert.equal(running.error, 'period_not_ended');
    assert.match(running.hint, new RegExp(`^Mark ${right} once 2027-06-30 has passed`));
    for (const day of ['2027-05-15', '2027-07-01']) {
      b.goTo(day);
      const { ok, error, hint, filingPeriods } = asAgent(wrong);
      const person = b.call('vat_mark_filed', { period: wrong });
      assert.deepEqual({ ok, error, hint, filingPeriods }, pick(person, 'ok', 'error', 'hint', 'filingPeriods'));
      assert.equal(error, 'not_a_filing_period');
    }
    assert.equal(waiting(), 0, 'nothing waits for a person that a person cannot approve');
  }
});

test('no way around it: neither the rates override, the internal door nor an agent\'s proposal', () => {
  const b = book({ at: '2026-12-23' });
  trade(b, 2026);
  for (const more of [{ overrideMissingRates: ['EUR'], overrideReason: 'x' }, { missingRatesSeen: ['EUR'] }, { runId: 'run_1' }]) {
    assert.equal(b.call('close_year', { year: '2026', ...more }).error, 'period_not_ended', JSON.stringify(more));
  }
  assert.equal(hardCloseYear(b.context(), { year: '2026', idempotencyKey: 'direct' }).error, 'period_not_ended');

  // The agent's seat, through the transport: refused at once, and nothing waits for a person.
  const asAgent = (name, input) => handleRest(name, { workspaceId: b.workspaceId, ...input }, { ...b.deps, actor: 'agent' });
  const waiting = () => b.db.prepare('SELECT COUNT(*) AS n FROM agent_action WHERE workspace_id = ?').get(b.workspaceId).n;
  b.must('vat_seed_defaults');
  b.must('set_vat_method', { vatMethod: 'effektiv', vatAccounting: 'soll' });
  assert.equal(asAgent('close_year', { year: '2026', idempotencyKey: 'a1' }).body.error, 'period_not_ended');
  assert.equal(asAgent('vat_mark_filed', { period: '2026-Q4', idempotencyKey: 'a2' }).body.error, 'period_not_ended');
  assert.equal(waiting(), 0);
  assert.deepEqual(sealed(b), []);
  // Over, both become proposals.
  b.goTo('2027-01-02');
  asAgent('vat_mark_filed', { period: '2026-Q4', idempotencyKey: 'a3' });
  asAgent('close_year', { year: '2026', idempotencyKey: 'a4' });
  assert.equal(waiting(), 2);
  assert.deepEqual(sealed(b), []);
});

test('a quarter an older version sealed too early answers a repeated filing with its locks', () => {
  const b = book({ at: '2027-02-15' });
  b.must('vat_seed_defaults');
  b.must('set_vat_method', { vatMethod: 'effektiv', vatAccounting: 'soll' });
  b.goTo('2027-04-01');
  const filed = b.must('vat_mark_filed', { period: '2027-Q1', idempotencyKey: 'q1' });
  b.goTo('2027-03-20');
  assert.deepEqual(b.must('vat_mark_filed', { period: '2027-Q1', idempotencyKey: 'q1' }).locks, filed.locks);
});

test('a VAT quarter is marked as filed only once it is over', () => {
  const b = book({ at: '2027-02-15' });
  b.must('vat_seed_defaults');
  b.must('set_vat_method', { vatMethod: 'effektiv', vatAccounting: 'soll' });
  assert.deepEqual(pick(b.call('vat_mark_filed', { period: '2027-Q2' }), 'ok', 'error', 'periodEnd'), { ok: false, error: 'period_not_ended', periodEnd: '2027-06-30' });
  const early = b.call('vat_mark_filed', { period: '2027-Q1', idempotencyKey: 'q1' });
  assert.equal(early.error, 'period_not_ended');
  assert.match(early.hint, /2027-Q1 once 2027-03-31 has passed/, 'it says from when');
  assert.match(early.hint, /liability ended inside the period/, 'and what holds for a final return');
  assert.deepEqual(sealed(b), []);
  b.goTo('2027-03-31');
  assert.equal(b.call('vat_mark_filed', { period: '2027-Q1', idempotencyKey: 'q1' }).error, 'period_not_ended');
  b.goTo('2027-04-01');
  b.must('vat_mark_filed', { period: '2027-Q1', idempotencyKey: 'q1' });
  assert.deepEqual(sealed(b).sort(), ['2027-01', '2027-02', '2027-03']);
});

test('neither closing entry is reversed, by any caller, on any day, and the next year stays at zero', () => {
  const b = book();
  trade(b, 2026);
  const { closingEntryId, carryEntryId } = b.must('close_year', { year: '2026' });
  const before = b.journal();
  const ctx = b.context();
  for (const entryId of [closingEntryId, carryEntryId]) {
    assert.equal(b.must('get_entry', { entryId }).reversalOwner.verb, 'close_year');
    for (const date of ['2027-01-05', '2026-12-31', undefined]) {
      const res = b.call('reverse_entry', { entryId, ...(date === undefined ? {} : { date }) });
      assert.deepEqual(pick(res, 'ok', 'error', 'year'), { ok: false, error: 'closing_entry_final', year: '2026' });
      assert.match(res.hint, /new year/);
    }
    // The engine-internal door, with the owner's own name.
    assert.equal(reverseOwnedEntry(ctx, { entryId, idempotencyKey: 'x' }, 'close_year').error, 'closing_entry_final');
  }
  assert.equal(b.journal(), before);
  assert.equal(b.must('income_statement', { periodStart: '2027-01-01', periodEnd: '2027-12-31' }).reingewinnMinor, 0);
  assert.equal(b.net('2979'), 0);
  // What to do instead works.
  b.post('2027-01-05', '6000', '1020', 50);
});

test('a storno of a closing entry booked before this rule can itself be taken back, and that puts the close in force again', () => {
  const b = book();
  trade(b, 2026);
  const { closingEntryId } = b.must('close_year', { year: '2026' });
  // As an older version left it: the mirror, through the engine's own posting door (no verb reaches this any more).
  const ctx = b.context();
  const lines = b.db.prepare('SELECT account_id AS account, base_debit_minor AS credit, base_credit_minor AS debit FROM journal_line WHERE entry_id = ?').all(closingEntryId)
    .map((l) => (l.debit > 0 ? { account: l.account, debit: l.debit } : { account: l.account, credit: l.credit }));
  const old = postEntry(ctx, { date: '2027-01-05', source: 'reversal', reversesEntryId: closingEntryId, idempotencyKey: 'old', lines });
  assert.equal(old.ok, true, JSON.stringify(old));
  assert.equal(b.net('2979'), c(8000));
  assert.equal(b.must('get_entry', { entryId: old.entryId }).reversalOwner, null);
  const repair = reverseEntry(ctx, { entryId: old.entryId, date: '2027-01-06', idempotencyKey: 'repair' });
  assert.equal(repair.ok, true, JSON.stringify(repair));
  assert.equal(b.net('2979'), 0);
  // The repair is the closing entry again, so it stays.
  assert.equal(b.call('reverse_entry', { entryId: repair.reversalId }).error, 'closing_entry_final');
});

test('a year with drafts in it waits until each is booked or deleted; other years\' drafts do not count (benchmark row year-silent)', () => {
  const b = book({ at: '2027-02-15' });
  trade(b, 2026);
  const draft = (date) => b.must('save_draft', b.entry(date, '6000', '1020', 50)).entryId;
  const [first, second] = [draft('2026-01-01'), draft('2026-12-31')];
  draft('2027-01-01');
  const beside = book({ at: '2027-02-15', beside: b });
  trade(beside, 2026);
  const before = b.journal();
  const refused = b.call('close_year', { year: '2026', idempotencyKey: 'k' });
  assert.deepEqual(pick(refused, 'ok', 'error', 'count', 'kinds', 'setting'), { ok: false, error: 'year_has_drafts', count: 2, kinds: [{ kind: 'journal_entry', count: 2, oldest: '2026-01-01', dated: '2026-01-01' }], setting: 'closing.year_open_drafts' });
  assert.deepEqual([b.journal(), sealed(b)], [before, []]);
  beside.must('close_year', { year: '2026' });
  b.must('delete_draft', { entryId: first });
  assert.equal(b.call('close_year', { year: '2026' }).count, 1);
  b.must('post_entry', { ...b.entry('2026-12-31', '6000', '1020', 50), entryId: second });
  assert.equal(b.must('close_year', { year: '2026', idempotencyKey: 'k' }).result, c(7950));
});

test('closing.year_open_drafts = allow: the year closes over a draft, which stays a draft', () => {
  const b = book({ at: '2027-02-15' });
  trade(b, 2026);
  const { entryId } = b.must('save_draft', b.entry('2026-06-01', '6000', '1020', 50));
  b.must('settings_set', { key: 'closing.year_open_drafts', value: 'allow' });
  assert.equal(b.must('close_year', { year: '2026' }).result, c(8000));
  assert.equal(b.must('get_entry', { entryId }).entry.status, 'draft');
});

test('an accrual and a provision saved as a draft hold the year like a journal draft, and each has its way out', () => {
  const b = book({ at: '2027-02-15' });
  trade(b, 2026);
  const { accrual } = b.must('accrual_create', { kind: 'accrued_expense', periodEnd: '2026-12-31', amountMinor: c(500), contraAccount: '6500', description: 'Strom Dezember' });
  const { provision } = b.must('provision_create', { reason: 'garantie', periodEnd: '2026-12-31', amountMinor: c(300), provisionAccount: '2600', expenseAccount: '6500', description: 'Garantiefälle' });
  assert.deepEqual(pick(b.call('close_year', { year: '2026' }), 'error', 'count', 'kinds'), {
    error: 'year_has_drafts', count: 2, kinds: [{ kind: 'accrual', count: 1, oldest: '2026-12-31', dated: '2026-12-31' }, { kind: 'provision', count: 1, oldest: '2026-12-31', dated: '2026-12-31' }],
  });
  // An agent hears it at once, and nothing waits for a person.
  const asAgent = handleRest('close_year', { workspaceId: b.workspaceId, year: '2026', idempotencyKey: 'agent-1' }, { ...b.deps, actor: 'agent' });
  assert.equal(asAgent.body.error, 'year_has_drafts');
  assert.equal(b.db.prepare('SELECT COUNT(*) AS n FROM agent_action WHERE workspace_id = ?').get(b.workspaceId).n, 0);
  b.must('accrual_post', { accrualId: accrual.id });
  b.must('provision_discard', { provisionId: provision.id });
  assert.equal(b.must('close_year', { year: '2026' }).result, c(7500));
});
