/**
 * G22 §11: `closing_overview` and `closing_get`, the page «Abschluss» as one answer. Each step is driven from open to
 * settled through the verbs a person uses, and each assertion names WHO settled it: the books, or a named act.
 * The reads write nothing, start nothing, and answer nothing of another workspace.
 * SYNTHETIC BY CONSTRUCTION: every company, amount and rate is invented.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

const { getAction } = await import('../../dist/api/registry.js');
const { SqliteStore } = await import('../../dist/core/store/sqlite-store.js');
const { fixedClock } = await import('../../dist/core/clock.js');
const { sequenceIdGen } = await import('../../dist/core/ids.js');
const { CLOSING_STEP_IDS, CLOSING_YEAR_GROUPS } = await import('../../dist/core/closing/index.js');
const { YEAR_CLOSE_TEMPLATE } = await import('../../dist/core/checklists/index.js');

const must = (res, what) => {
  assert.equal(res.ok, true, `${what}: ${JSON.stringify(res)}`);
  return res;
};
let seq = 0;
const key = (tag) => `cl-${tag}-${(seq += 1)}`;

/** One store whose clock can move: a book kept from January, read later in the year. */
function world(at = '2026-01-05T09:00:00.000Z') {
  let now = at;
  const clock = { now: () => now };
  const deps = { store: new SqliteStore({ clock }), clock, ids: sequenceIdGen(), actor: 'studio' };
  const workspaceId = must(getAction('create_workspace').run(deps, { name: 'Tannhof Beispiel GmbH', idempotencyKey: key('ws') }), 'create').workspaceId;
  const w = {
    deps,
    wid: workspaceId,
    at: (t) => { now = t; },
    call: (name, input = {}) => getAction(name).run(deps, { workspaceId, ...input }),
  };
  w.write = (name, input) => must(w.call(name, { ...input, idempotencyKey: key(name) }), name);
  w.accId = (number) => deps.store.db.prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?').get(workspaceId, number).id;
  w.post = (date, debit, credit, minor, extra = {}) =>
    w.write('post_entry', { date, source: 'manual', description: 'Beispielbuchung', ...extra, lines: [{ account: w.accId(debit), debit: minor }, { account: w.accId(credit), credit: minor }] });
  w.get = (period) => must(w.call('closing_get', { period }), 'closing_get');
  w.step = (period, id) => w.get(period).steps.find((s) => s.stepId === id);
  return w;
}

const snapshot = (db) =>
  JSON.stringify(
    db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all().map(({ name }) => [name, db.prepare(`SELECT * FROM "${name}"`).all()]),
  );

test('a month walks before_books, running, open, ready, soft and hard, and only an ended unlocked month owes a figure', () => {
  const w = world('2026-05-10T09:00:00.000Z');
  w.post('2026-05-12', '6500', '1020', 12_000);
  assert.equal(w.get('2026-04').phase, 'before_books');
  assert.equal(w.get('2026-04').openSteps, null);
  const running = w.get('2026-05');
  assert.equal(running.phase, 'running');
  assert.equal(running.openSteps, null);
  assert.ok(running.steps.every((s) => s.state === 'waiting' && s.by === null && s.dueAt === null), 'a running month owes nothing');

  w.at('2026-06-03T09:00:00.000Z');
  const open = w.get('2026-05');
  assert.equal(open.phase, 'open');
  assert.equal(open.dueAt, '2026-06-10', 'ten days after the month end');
  assert.equal(open.baseCurrency, 'CHF', 'the figures name their unit');
  assert.deepEqual(open.steps.filter((s) => s.state === 'open').map((s) => [s.stepId, s.code]), [['accruals', 'unanswered'], ['review', 'approved_of']]);
  assert.equal(open.openSteps, 2);

  for (const e of must(w.call('review_status', { period: '2026-05' }), 'review').entries) w.write('approve_entry', { entryId: e.entryId });
  const run = w.write('checklist_start', { templateId: 'month_close', period: '2026-05' });
  w.write('checklist_item_complete', { runId: run.runId, itemId: 'accruals_needed', evidence: { kind: 'choice', ref: 'no' } });
  const ready = w.get('2026-05');
  assert.equal(ready.phase, 'ready');
  assert.equal(ready.openSteps, 0);

  w.write('close_month', { period: '2026-05' });
  const soft = w.get('2026-05');
  assert.equal(soft.phase, 'soft');
  assert.equal(soft.openSteps, null);
  assert.deepEqual([soft.lock.scope, soft.lock.kind, soft.lock.by.kind], ['month', 'soft', 'studio']);
  w.write('lock_period', { period: '2026-05', kind: 'hard' });
  assert.equal(w.get('2026-05').phase, 'hard');
});

test('who settled a step: the books carry no date, a ticked step names its actor and moment', () => {
  const w = world();
  w.at('2026-02-03T09:00:00.000Z');
  w.post('2026-01-12', '6500', '1020', 45_000);
  const debtors = w.step('2026-01', 'debtors');
  assert.deepEqual([debtors.state, debtors.code, debtors.by, debtors.at], ['done', 'matches', { kind: 'books', name: null }, null]);

  // A hand booking on 1100 that no open invoice carries: the register and the account differ until acknowledged.
  w.post('2026-01-20', '1100', '3000', 25_000);
  const differs = w.step('2026-01', 'debtors');
  assert.deepEqual([differs.state, differs.code, differs.detail.differenceMinor], ['open', 'differs', -25_000]);
  const run = w.write('checklist_start', { templateId: 'month_close', period: '2026-01' });
  w.write('checklist_item_complete', { runId: run.runId, itemId: 'open_items_debtors', evidence: { kind: 'signoff', ref: 'Beispielnotiz' } });
  const ticked = w.step('2026-01', 'debtors');
  assert.deepEqual([ticked.state, ticked.code, ticked.by.kind, ticked.at], ['done', 'acknowledged', 'studio', '2026-02-03T09:00:00.000Z']);
  // The acknowledgement is bound to its figures: one more hand booking opens the step again.
  w.post('2026-01-21', '1100', '3000', 100);
  assert.equal(w.step('2026-01', 'debtors').state, 'open');
});

test('accruals: a draft wins over «Nicht nötig», a booked one is done, its Storno opens the step again', () => {
  const w = world();
  w.at('2026-02-03T09:00:00.000Z');
  w.post('2026-01-12', '6500', '1020', 45_000);
  const run = w.write('checklist_start', { templateId: 'month_close', period: '2026-01' });
  w.write('checklist_item_complete', { runId: run.runId, itemId: 'accruals_needed', evidence: { kind: 'choice', ref: 'no' } });
  const no = w.step('2026-01', 'accruals');
  assert.deepEqual([no.state, no.code, no.by.kind], ['not_needed', 'answered_no', 'studio']);
  const draft = w.write('accrual_create', { kind: 'accrued_expense', periodEnd: '2026-01-31', amountMinor: 80_000, contraAccount: w.accId('6500'), description: 'Beispielrechnung folgt' });
  const open = w.step('2026-01', 'accruals');
  assert.deepEqual([open.state, open.code, open.count], ['open', 'drafts', 1], 'the answer of before does not hide a draft');
  w.write('accrual_post', { accrualId: draft.accrual.id });
  const done = w.step('2026-01', 'accruals');
  assert.deepEqual([done.state, done.code, done.count, done.by.kind, done.at], ['done', 'booked', 1, 'studio', '2026-02-03T09:00:00.000Z']);
  w.write('accrual_reverse', { accrualId: draft.accrual.id });
  assert.notEqual(w.step('2026-01', 'accruals').state, 'done');
});

test('fx: missing rate, to book, booked, reverted; the figures are the revaluation the engine computes', () => {
  const w = world();
  assert.equal(w.step('2026-01', 'fx').state, 'waiting');
  w.write('record_exchange_rate', { baseCurrency: 'EUR', rate: '0.9400', asOf: '2026-01-10', source: 'manual' });
  w.post('2026-01-10', '1100', '3000', 100_000, { currency: 'EUR', fxRate: '0.9400' });
  w.at('2026-05-04T09:00:00.000Z');
  const missing = w.step('2026-04', 'fx');
  assert.deepEqual([missing.state, missing.code, missing.count], ['open', 'rates_missing', 1]);
  w.write('record_exchange_rate', { baseCurrency: 'EUR', rate: '0.9300', asOf: '2026-04-30', source: 'manual' });
  assert.equal(w.step('2026-04', 'fx').code, 'to_book');
  const posted = w.write('post_fx_revaluation', { periodEnd: '2026-04-30' });
  assert.equal(posted.totalUnrealisedMinor, -1_000);
  assert.deepEqual([w.step('2026-04', 'fx').state, w.step('2026-04', 'fx').code], ['done', 'booked']);
  w.write('fx_revaluation_reverse', { runId: posted.runId });
  // The default: a corrected revaluation can follow, so the step reads like a day nobody has revalued yet.
  assert.deepEqual([w.step('2026-04', 'fx').state, w.step('2026-04', 'fx').code], ['open', 'to_book']);
  // Blocked: the engine books the day no second time, and the step says so.
  w.write('settings_set', { key: 'closing.revalue_after_reversal', value: 'blocked' });
  assert.deepEqual([w.step('2026-04', 'fx').state, w.step('2026-04', 'fx').code], ['open', 'reversed']);
  assert.equal(w.call('post_fx_revaluation', { periodEnd: '2026-04-30', idempotencyKey: key('again') }).error, 'already_posted');
});

test('fx: the year reads its own revaluation as booked, and as reversed after its reversal', () => {
  const w = world();
  w.post('2026-01-10', '1100', '3000', 100_000, { currency: 'EUR', fxRate: '0.9400' });
  w.at('2027-01-20T09:00:00.000Z');
  w.write('record_exchange_rate', { baseCurrency: 'EUR', rate: '0.9300', asOf: '2026-12-31', source: 'manual' });
  assert.equal(w.step('2026', 'fx').state, 'open');
  const posted = w.write('post_fx_revaluation', { periodEnd: '2026-12-31' });
  assert.equal(w.step('2026', 'fx').state, 'done');
  assert.equal(w.get('2026').checklist.items.find((i) => i.itemId === 'fx_posted').probeResult.found, true);
  w.write('fx_revaluation_reverse', { runId: posted.runId });
  assert.notEqual(w.step('2026', 'fx').code, 'reversed');
  w.write('settings_set', { key: 'closing.revalue_after_reversal', value: 'blocked' });
  assert.deepEqual([w.step('2026', 'fx').state, w.step('2026', 'fx').code], ['open', 'reversed']);
});

test('fx: the year says a missing rate too, while its checklist rows read «excluded»', () => {
  const w = world();
  w.post('2026-01-10', '1100', '3000', 100_000, { currency: 'EUR', fxRate: '0.9400' });
  w.at('2027-01-20T09:00:00.000Z');
  const fx = w.step('2026', 'fx');
  assert.deepEqual([fx.state, fx.code, fx.count], ['open', 'rates_missing', 1]);
});

test('fx: no position is not needed, by the books', () => {
  const w = world();
  w.at('2026-02-03T09:00:00.000Z');
  const s = w.step('2026-01', 'fx');
  assert.deepEqual([s.state, s.code, s.by.kind], ['not_needed', 'no_positions', 'books']);
});

test('MWST: a month inside the quarter needs nothing, the quarter end is open until filed, and filing locks it hard', () => {
  const w = world();
  w.write('vat_seed_defaults', {});
  w.write('set_vat_method', { vatMethod: 'effektiv', vatAccounting: 'soll' });
  w.at('2026-04-04T09:00:00.000Z');
  assert.deepEqual([w.step('2026-02', 'vat').state, w.step('2026-02', 'vat').code, w.step('2026-02', 'vat').detail.period], ['not_needed', 'not_period_end', '2026-Q1']);
  const march = w.step('2026-03', 'vat');
  assert.deepEqual([march.state, march.code], ['open', 'not_filed']);
  assert.equal(march.dueAt, must(w.call('vat_periods', { year: '2026' }), 'periods').periods.find((p) => p.label === '2026-Q1').filingDueDate);
  w.write('vat_mark_filed', { period: '2026-Q1' });
  const after = w.get('2026-03');
  assert.equal(after.phase, 'hard');
  const filed = after.steps.find((s) => s.stepId === 'vat');
  assert.deepEqual([filed.state, filed.code, filed.by.kind, filed.at], ['done', 'filed', 'studio', '2026-04-04T09:00:00.000Z']);
});

test('the review step follows closing.step_review, and the due date closing.due_days, on an open run too', () => {
  const w = world();
  w.at('2026-02-03T09:00:00.000Z');
  w.post('2026-01-12', '6500', '1020', 45_000);
  const run = w.write('checklist_start', { templateId: 'month_close', period: '2026-01' });
  assert.deepEqual(w.get('2026-01').steps.map((s) => s.stepId), [...CLOSING_STEP_IDS]);
  w.write('settings_set', { key: 'closing.step_review', value: 'off' });
  w.write('settings_set', { key: 'closing.due_days', value: 20 });
  const got = w.get('2026-01');
  assert.ok(!got.steps.some((s) => s.stepId === 'review'));
  assert.equal(got.dueAt, '2026-02-20');
  assert.equal(must(w.call('checklist_get', { runId: run.runId }), 'run').items.find((i) => i.itemId === 'no_drafts').dueAt, '2026-02-20');
});

test('the year: 13 groups hold every item once, the months row counts closed months, a running year waits', () => {
  const grouped = CLOSING_YEAR_GROUPS.flatMap((g) => [...g.itemIds]);
  assert.equal(new Set(grouped).size, grouped.length);
  assert.deepEqual([...grouped].sort(), YEAR_CLOSE_TEMPLATE.items.map((i) => i.itemId).sort());
  const w = world();
  w.at('2026-03-03T09:00:00.000Z');
  w.write('close_month', { period: '2026-01' });
  const year = w.get('2026');
  assert.equal(year.phase, 'running');
  assert.deepEqual([year.closedMonths, year.monthCount], [1, 12]);
  assert.equal(year.steps.length, 13);
  assert.ok(year.steps.every((s) => s.state === 'waiting'));
  assert.deepEqual([year.steps[0].code, year.steps[0].count, year.steps[0].total], ['months_closed', 1, 12]);
  w.at('2027-01-20T09:00:00.000Z');
  const ended = w.get('2026');
  assert.equal(ended.phase, 'open');
  assert.equal(ended.openSteps, ended.steps.filter((s) => s.state === 'open').length);
  assert.deepEqual([ended.steps[0].state, ended.steps[0].code, ended.steps[0].count], ['open', 'months_closed', 1]);
});

test('the last month takes its answers from the open year run, and names that run for the acts', () => {
  const w = world();
  w.at('2027-01-20T09:00:00.000Z');
  w.post('2026-12-12', '6500', '1020', 45_000);
  const year = w.write('checklist_start', { templateId: 'year_close', period: '2026' });
  assert.equal(w.step('2026-12', 'accruals').code, 'unanswered');
  w.write('checklist_item_complete', { runId: year.runId, itemId: 'accruals_needed', evidence: { kind: 'choice', ref: 'no' } });
  const got = w.get('2026-12');
  assert.deepEqual([got.run.runId, got.run.templateId], [year.runId, 'year_close']);
  assert.equal(got.steps.find((s) => s.stepId === 'accruals').code, 'answered_no');
});

test('a sealed year covers its months: the lock reads the seal, whatever the month carries', () => {
  const w = world();
  w.at('2027-01-20T09:00:00.000Z');
  w.write('close_month', { period: '2026-05' });
  w.write('close_year', { year: '2026' });
  const may = w.get('2026-05');
  assert.deepEqual([may.phase, may.lock.scope, may.lock.reason], ['hard', 'year', 'year_close']);
  const o = must(w.call('closing_overview', { year: '2026' }), 'overview');
  assert.deepEqual([o.summary.phase, o.summary.closedMonths], ['hard', 12]);
});

test('overview and month agree on every figure (one count, D276), newest month first, a broken fiscal year keeps its own months', () => {
  const w = world();
  w.at('2026-07-03T09:00:00.000Z');
  w.post('2026-01-12', '6500', '1020', 45_000);
  w.post('2026-03-12', '6500', '1020', 45_000);
  const o = must(w.call('closing_overview', {}), 'overview');
  assert.equal(o.months[0].period, '2026-12');
  for (const m of o.months) {
    const one = w.get(m.period);
    assert.deepEqual([one.phase, one.openSteps, one.dueAt], [m.phase, m.openSteps, m.dueAt], m.period);
  }
  w.deps.store.db.prepare('UPDATE workspace SET fiscal_year_start = ? WHERE id = ?').run('04-01', w.wid);
  const f = must(w.call('closing_overview', { year: '2026' }), 'broken year');
  assert.deepEqual([f.months.at(-1).period, f.months[0].period], ['2026-04', '2027-03']);
});

test('starting over: an abandoned run answers nothing any more, a restart opens an empty one, the December month follows', () => {
  const w = world();
  w.at('2027-01-20T09:00:00.000Z');
  w.post('2026-12-12', '6500', '1020', 45_000);
  for (const [period, templateId] of [['2026-11', 'month_close'], ['2026', 'year_close']]) {
    const first = w.write('checklist_start', { templateId, period });
    w.write('checklist_item_complete', { runId: first.runId, itemId: 'accruals_needed', evidence: { kind: 'choice', ref: 'no' } });
    const answer = () => w.get(period).checklist.items.find((i) => i.itemId === 'accruals_needed');
    assert.equal(answer().choice.source, 'human');
    w.write('checklist_abandon', { runId: first.runId });
    assert.equal(w.get(period).run, null, period);
    assert.notEqual(answer().choice?.source, 'human', `${period}: the abandoned answer no longer counts`);
    const again = w.write('checklist_start', { templateId, period, restart: true });
    assert.equal(again.created, true);
    assert.equal(w.get(period).run.runId, again.runId);
    w.write('checklist_item_complete', { runId: again.runId, itemId: 'accruals_needed', evidence: { kind: 'choice', ref: 'no' } });
    assert.equal(answer().choice.source, 'human');
  }
  assert.equal(w.step('2026-12', 'accruals').code, 'answered_no', 'December reads the fresh year run');
});

test('the last day of a month still belongs to it: nothing is owed before the next day', () => {
  const w = world();
  w.at('2026-01-31T09:00:00.000Z');
  assert.equal(w.get('2026-01').phase, 'running');
  assert.ok(w.get('2026-01').steps.every((s) => s.state === 'waiting'));
  w.at('2026-02-01T09:00:00.000Z');
  assert.notEqual(w.get('2026-01').phase, 'running');
});

test('drafts: the step counts them and opens again with each', () => {
  const w = world();
  w.at('2026-02-03T09:00:00.000Z');
  assert.equal(w.step('2026-01', 'entries').state, 'done');
  w.write('save_draft', { date: '2026-01-15', source: 'manual', lines: [{ account: w.accId('6500'), debit: 5_000 }, { account: w.accId('1000'), credit: 5_000 }] });
  const s = w.step('2026-01', 'entries');
  assert.deepEqual([s.state, s.code, s.count, s.by], ['open', 'drafts', 1, null]);
});

test('customers and suppliers are two steps: a difference on one leaves the other settled', () => {
  const w = world();
  w.at('2026-02-03T09:00:00.000Z');
  w.post('2026-01-20', '1100', '3000', 25_000);
  assert.deepEqual([w.step('2026-01', 'debtors').code, w.step('2026-01', 'creditors').code], ['differs', 'matches']);
  const x = world();
  x.at('2026-02-03T09:00:00.000Z');
  x.post('2026-01-20', '6500', '2000', 25_000);
  assert.deepEqual([x.step('2026-01', 'debtors').code, x.step('2026-01', 'creditors').code], ['matches', 'differs']);
});

test('the review step is done with the last approval, not with the first', () => {
  const w = world();
  w.at('2026-02-03T09:00:00.000Z');
  w.post('2026-01-12', '6500', '1020', 45_000);
  w.post('2026-01-13', '6500', '1020', 46_000);
  const [a, b] = must(w.call('review_status', { period: '2026-01' }), 'review').entries;
  w.write('approve_entry', { entryId: a.entryId });
  const half = w.step('2026-01', 'review');
  assert.deepEqual([half.state, half.count, half.total], ['open', 1, 2]);
  w.write('approve_entry', { entryId: b.entryId });
  const all = w.step('2026-01', 'review');
  assert.deepEqual([all.state, all.code, all.by.kind], ['done', 'all_approved', 'studio']);
});

test('bank: a check that could not run is open and says so, never done', () => {
  const w = world('2026-02-03T09:00:00.000Z');
  w.post('2026-01-05', '1020', '2800', 100_000);
  w.write('create_bank_account', { name: 'Musterbank Konto', iban: 'CH9300762011623852957', currency: 'CHF', ledgerAccountId: w.accId('1020') });
  w.deps.store.db.exec('ALTER TABLE bank_statement RENAME TO bank_statement_away');
  const bank = w.step('2026-01', 'bank');
  assert.deepEqual([bank.state, bank.code, bank.by], ['open', 'unavailable', null]);
});

test('bank: no statement, one that ends too early, one that differs, an open line, and the balance that agrees', () => {
  const w = world();
  w.at('2026-02-03T09:00:00.000Z');
  w.post('2026-01-05', '1020', '2800', 100_000);
  const account = w.write('create_bank_account', { name: 'Musterbank Konto', iban: 'CH9300762011623852957', currency: 'CHF', ledgerAccountId: w.accId('1020') });
  const id = account.bankAccount?.id ?? account.bankAccountId ?? account.id;
  assert.deepEqual([w.step('2026-01', 'bank').state, w.step('2026-01', 'bank').code], ['not_needed', 'no_statement']);
  const db = w.deps.store.db;
  const statement = db.prepare(
    `INSERT INTO bank_statement (id, workspace_id, bank_account_id, message_type, statement_id, page_number, last_page_ind, content_hash, from_date, to_date, opening_balance_minor, closing_balance_minor, balance_currency, txn_count, imported_by, imported_at)
     VALUES (?, ?, ?, 'camt053', ?, 1, 1, '', ?, ?, 0, ?, 'CHF', 0, 'studio', '2026-02-01T00:00:00.000Z')`,
  );
  statement.run('st1', w.wid, id, 'BSP-1', '2026-01-01', '2026-01-15', 100_000);
  assert.equal(w.step('2026-01', 'bank').code, 'statement_missing');
  statement.run('st2', w.wid, id, 'BSP-2', '2026-01-16', '2026-01-31', 90_000);
  const differs = w.step('2026-01', 'bank');
  assert.deepEqual([differs.state, differs.code, Math.abs(differs.detail.accounts[0].differenceMinor)], ['open', 'balance_differs', 10_000]);
  db.prepare('UPDATE bank_statement SET closing_balance_minor = 100000 WHERE id = ?').run('st2');
  const agrees = w.step('2026-01', 'bank');
  assert.deepEqual([agrees.state, agrees.code, agrees.by.kind], ['done', 'reconciled', 'books']);
  db.prepare(
    `INSERT INTO bank_txn (id, workspace_id, bank_account_id, statement_id, entry_key, amount_minor, currency, credit_debit, booking_date, value_date, classification, created_at)
     VALUES ('tx1', ?, ?, 'st2', 'k1', 4500, 'CHF', 'DBIT', '2026-01-20', '2026-01-20', 'debit', '2026-02-01T00:00:00.000Z')`,
  ).run(w.wid, id);
  const open = w.step('2026-01', 'bank');
  assert.deepEqual([open.state, open.code, open.count, open.by], ['open', 'lines_open', 1, null]);
});

test('a tax provision draft keeps the step open like every other draft', () => {
  const w = world();
  w.at('2026-02-03T09:00:00.000Z');
  w.write('provision_create', { reason: 'steuern', periodEnd: '2026-01-31', amountMinor: 30_000, provisionAccount: w.accId('2600'), expenseAccount: w.accId('8900'), description: 'Beispiel' });
  const s = w.step('2026-01', 'accruals');
  assert.deepEqual([s.state, s.code, s.count], ['open', 'drafts', 1]);
});

test('looking writes nothing and starts nothing', () => {
  const w = world();
  w.at('2026-07-03T09:00:00.000Z');
  w.post('2026-01-12', '6500', '1020', 45_000);
  const before = snapshot(w.deps.store.db);
  must(w.call('closing_overview', {}), 'overview');
  w.get('2026-01');
  w.get('2026-06');
  w.get('2025');
  assert.equal(snapshot(w.deps.store.db), before);
});

test('§H-TENANT: a second book in the same file changes no answer', () => {
  const w = world();
  w.at('2026-02-03T09:00:00.000Z');
  w.post('2026-01-12', '6500', '1020', 45_000);
  const before = JSON.stringify([w.get('2026-01'), w.call('closing_overview', {})]);
  const other = must(getAction('create_workspace').run(w.deps, { name: 'Zweitbuch Beispiel AG', idempotencyKey: key('ws2') }), 'second').workspaceId;
  const inOther = (name, input) => must(getAction(name).run(w.deps, { workspaceId: other, idempotencyKey: key(name), ...input }), name);
  const acc = (n) => w.deps.store.db.prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?').get(other, n).id;
  inOther('post_entry', { date: '2026-01-15', source: 'manual', description: 'Fremd', lines: [{ account: acc('1100'), debit: 99_900 }, { account: acc('3000'), credit: 99_900 }] });
  inOther('accrual_create', { kind: 'accrued_expense', periodEnd: '2026-01-31', amountMinor: 5_000, contraAccount: acc('6500'), description: 'Fremd' });
  inOther('checklist_start', { templateId: 'month_close', period: '2026-01' });
  inOther('close_month', { period: '2026-01' });
  assert.equal(JSON.stringify([w.get('2026-01'), w.call('closing_overview', {})]), before);
  // The last month borrows from a year run of ITS OWN book only.
  w.at('2027-01-20T09:00:00.000Z');
  const theirs = inOther('checklist_start', { templateId: 'year_close', period: '2026' });
  inOther('checklist_item_complete', { runId: theirs.runId, itemId: 'accruals_needed', evidence: { kind: 'choice', ref: 'no' } });
  const december = w.get('2026-12');
  assert.equal(december.run, null);
  assert.notEqual(december.steps.find((x) => x.stepId === 'accruals').code, 'answered_no');
});

test('a period that is no month and no year is refused by name', () => {
  const w = world();
  for (const period of ['2026-13', '2026-Q1', '26', '0000']) assert.equal(w.call('closing_get', { period }).error, 'invalid_period', period);
  assert.equal(w.call('closing_get', {}).ok, false);
  assert.equal(w.call('closing_overview', { year: '26' }).error, 'invalid_input');
});
