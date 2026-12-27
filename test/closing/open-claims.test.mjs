/**
 * M-S6: a month closes over expense claims nobody approved. A claim books on the day of its approval, so the cost goes
 * missing in the month; the step «Unfertige Buchungen» and the month-end list name it. Nothing is refused. Synthetic data only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

const { getAction } = await import('../../dist/api/registry.js');
const { SqliteStore } = await import('../../dist/core/store/sqlite-store.js');
const { makeContext } = await import('../../dist/core/context.js');
const { ok, err } = await import('../../dist/core/result.js');
const { monthEndChecklist } = await import('../../dist/core/agent/checklist.js');
const { sequenceIdGen } = await import('../../dist/core/ids.js');

const must = (res) => {
  assert.equal(res.ok, true, JSON.stringify(res));
  return res;
};
let n = 0;
const key = () => `oc-${(n += 1)}`;

function book(base) {
  let now = '2026-01-05T09:00:00.000Z';
  const clock = { now: () => now };
  const deps = base === undefined ? { store: new SqliteStore({ clock }), clock, ids: sequenceIdGen(), actor: 'studio' } : { ...base, clock };
  const workspaceId = must(getAction('create_workspace').run(deps, { name: 'Tannhof Beispiel GmbH', idempotencyKey: key() })).workspaceId;
  const call = (name, input = {}) => getAction(name).run(deps, { workspaceId, ...input });
  const write = (name, input) => must(call(name, { ...input, idempotencyKey: key() }));
  now = '2026-06-03T09:00:00.000Z';
  const employeeId = write('hr_employee_upsert', { employee: { firstName: 'Lea', lastName: 'Beispiel', employmentPct: 100, startsOn: '2026-01-01' } }).employeeId;
  const claim = (...lines) => {
    const { claimId } = write('expense_claim_create', { employeeId, title: 'Mai' });
    for (const [expenseDate, amountMinor, category = 'meals'] of lines) write('expense_line_upsert', { claimId, line: { expenseDate, category, amountMinor, taxCode: null } });
    return claimId;
  };
  const step = (period) => must(call('closing_get', { period })).steps.find((s) => s.stepId === 'entries');
  const listed = (period) => must(call('month_end_checklist', { period })).items.find((i) => i.kind === 'open_claims');
  return { deps, workspaceId, call, write, claim, step, listed };
}

test('open claims with a cost up to the month end are named, and the month can still close', () => {
  const b = book();
  assert.deepEqual([b.step('2026-05').code, b.step('2026-05').detail.openClaims, b.listed('2026-05').status], ['complete', 0, 'ok']);
  const draft = b.claim(['2026-05-12', 3300], ['2026-06-01', 1000]);
  const waiting = b.claim(['2026-05-31', 2700]);
  b.write('expense_claim_submit', { claimId: waiting });
  b.claim(['2026-06-01', 900]);
  b.claim();
  const step = b.step('2026-05');
  assert.deepEqual([step.state, step.code, step.count, step.detail.openClaims], ['done', 'claims_open', 2, 2]);
  assert.deepEqual(b.listed('2026-05'), { kind: 'open_claims', count: 2, drillIds: [draft, waiting], status: 'attention' });
  assert.equal(b.listed('2026-04').count, 0);
  b.write('expense_claim_cancel', { claimId: draft });
  assert.equal(b.step('2026-05').count, 1);
  b.write('close_month', { period: '2026-05' });
  assert.equal(b.step('2026-05').detail.openClaims, 1, 'closed, and still said');
});

test('a claim that is only pay is no cost of the month', () => {
  const b = book();
  b.write('expense_category_upsert', { category: { id: 'commute', label: 'Arbeitsweg', accountNumber: '6200', lohnausweisClass: 'salary' } });
  b.claim(['2026-05-12', 8000, 'commute']);
  assert.equal(b.step('2026-05').detail.openClaims, 0);
});

test('the claims of another company are neither counted nor listed', () => {
  const mine = book();
  const theirs = book(mine.deps);
  theirs.claim(['2026-05-12', 3300]);
  assert.equal(theirs.step('2026-05').detail.openClaims, 1);
  assert.equal(mine.step('2026-05').detail.openClaims, 0);
  assert.deepEqual([mine.listed('2026-05').count, mine.listed('2026-05').drillIds], [0, []]);
});

test('who may read the books but no claims learns how many wait, not which', () => {
  const b = book();
  const id = b.claim(['2026-05-12', 3300]);
  const seen = (caps) => {
    const ctx = makeContext(b.deps.store, { workspaceId: b.workspaceId, actor: 'leser', clock: b.deps.clock, ids: b.deps.ids, capabilities: { assert: (c) => (caps.includes(c) ? ok({}) : err('permission_denied', { capability: c })) } });
    const item = must(monthEndChecklist(ctx, { period: '2026-05' })).items.find((i) => i.kind === 'open_claims');
    return [item.count, item.drillIds];
  };
  assert.deepEqual(seen(['read_books']), [1, []]);
  assert.deepEqual(seen(['read_books', 'spesen.approve']), [1, [id]]);
});
