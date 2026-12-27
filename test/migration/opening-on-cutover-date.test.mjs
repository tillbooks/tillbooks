/**
 * A migration plan opens the books on its own cutover date. It used to open them on the first day of the business year,
 * whatever the plan said, so the result in the list of a year end counted in the new year. Every figure is invented.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { getAction } from '../../dist/api/registry.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';
import { grantRealBackup } from './backup-support.mjs';

const WITH_RESULT = [['1020', 9000], ['2800', -1000], ['3200', -20_000], ['6000', 12_000]];
const AFTER_CLOSE = [['1020', 9000], ['2800', -1000], ['2970', -8000]];

/** As the check hashes itself. */
const sha256Canonical = (v) => createHash('sha256').update(JSON.stringify(v)).digest('hex');

function migrate(today, cutoverDate, rows, before = undefined, approved = undefined, yearStart = '01-01') {
  const deps = freshDeps();
  let day = today;
  deps.clock = { now: () => `${day}T09:00:00.000Z` };
  const { workspaceId } = mintWorkspace(deps, 'Umzug Muster GmbH', 'w');
  deps.store.db.prepare('UPDATE workspace SET fiscal_year_start = ? WHERE id = ?').run(yearStart, workspaceId);
  let n = 0;
  const call = (verb, input = {}, actor) => getAction(verb).run(actor === undefined ? deps : { ...deps, actor }, { workspaceId, ...input });
  const must = (verb, input = {}, actor) => {
    const r = call(verb, { idempotencyKey: `m${(n += 1)}`, ...input }, actor);
    assert.equal(r.ok, true, `${verb}: ${JSON.stringify(r).slice(0, 500)}`);
    return r;
  };
  const csv = `account,balance\n${rows.map((r) => r.join(',')).join('\n')}\n`;
  const fileId = must('files_upload', { title: 'Saldenliste', filename: 'saldenliste.csv', mime: 'text/csv', contentBase64: Buffer.from(csv).toString('base64') }).file.id;
  const { planId } = must('migration_create_plan', { sourceSystem: 'csv', cutoverDate, localePack: 'ch' });
  must('migration_discover_source', { fileIds: [fileId], planId });
  const { stepId } = must('migration_set_scope', { planId, classes: [{ dataClass: 'opening_balances', include: true }] }).steps[0];
  for (const [account, francs] of rows) must('migration_declare_control_total', { planId, stepId, kind: 'trial_balance_matches_source', scope: account, declaredMinor: francs * 100 });
  must('migration_trial_load_step', { planId, stepId });
  grantRealBackup(deps, planId);
  before?.({ must });
  const commit = () => {
    const { checkHash } = must('migration_commit_step', { planId, stepId, idempotencyKey: `ask${(n += 1)}` });
    must('migration_record_approval', { planId, stepId, checkHash }, 'studio');
    approved?.({ db: deps.store.db, stepId, planId, checkHash });
    return call('migration_commit_step', { planId, stepId, idempotencyKey: `commit${(n += 1)}` });
  };
  const committed = commit();
  const profit = (year) => must('income_statement', { periodStart: `${year}-01-01`, periodEnd: `${year}-12-31` }).reingewinnMinor;
  const journal = () => deps.store.db.prepare('SELECT date, source FROM journal_entry WHERE workspace_id = ? ORDER BY rowid').all(workspaceId).map((r) => `${r.date} ${r.source}`);
  return {
    committed,
    commit,
    profit,
    journal,
    call,
    must,
    db: deps.store.db,
    stepId,
    planId,
    days: journal().map((l) => l.slice(0, 10)),
    go: (next) => (day = next),
    rollback: () => call('migration_rollback_step', { planId, stepId, confirmed: true, idempotencyKey: `back${(n += 1)}` }, 'studio'),
    step: () => deps.store.db.prepare('SELECT status FROM migration_step WHERE id = ?').get(stepId).status,
  };
}

test('the list of a year end keeps its result in the old year', () => {
  const m = migrate('2027-01-05', '2026-12-31', WITH_RESULT);
  assert.equal(m.committed.ok, true, JSON.stringify(m.committed));
  assert.deepEqual(m.days, ['2026-12-31']);
  assert.equal(m.profit('2026'), 800_000);
  assert.equal(m.profit('2027'), 0);
});

test('a switch in mid-year keeps the result of the running year in it, on the day of the switch', () => {
  const m = migrate('2026-10-05', '2026-10-01', WITH_RESULT);
  assert.equal(m.committed.ok, true, JSON.stringify(m.committed));
  assert.deepEqual(m.days, ['2026-10-01']);
  assert.equal(m.profit('2026'), 800_000);
});

test('a switch on the first day takes the list after the closing entry and refuses the one before it', () => {
  const closed = migrate('2027-01-05', '2027-01-01', AFTER_CLOSE);
  assert.equal(closed.committed.ok, true, JSON.stringify(closed.committed));
  assert.equal(closed.profit('2027'), 0);
  const open = migrate('2027-01-05', '2027-01-01', WITH_RESULT);
  assert.equal(open.committed.error, 'opening_carries_result');
  assert.deepEqual(open.days, []);
});

// --- Taking a plan back -------------------------------------------------------------------------

for (const [what, list, profit] of [['with its result', WITH_RESULT, 800_000], ['after the closing entry', AFTER_CLOSE, 0]]) {
  test(`a year-end plan taken back in the new year leaves nothing in either year, and commits again: the list ${what}`, () => {
    const m = migrate('2027-01-05', '2026-12-31', list);
    assert.equal(m.profit('2026'), profit);
    m.go('2027-01-09');
    const back = m.rollback();
    assert.equal(back.ok, true, JSON.stringify(back));
    assert.equal('reversedLate' in back, false, 'on its own day nothing has to be said');
    assert.deepEqual(m.journal(), ['2026-12-31 import', '2026-12-31 reversal']);
    assert.deepEqual([m.profit('2026'), m.profit('2027')], [0, 0]);
    m.must('migration_trial_load_step', { planId: m.planId, stepId: m.stepId });
    const again = m.commit();
    assert.equal(again.ok, true, `a plan taken back commits again: ${JSON.stringify(again)}`);
    assert.deepEqual([m.profit('2026'), m.profit('2027')], [profit, 0]);
  });
}

test('a plan whose opening stands on the first day goes back on that day, also a year later', () => {
  const m = migrate('2026-01-05', '2026-01-01', AFTER_CLOSE);
  m.go('2027-01-09');
  assert.equal(m.rollback().ok, true);
  assert.deepEqual(m.journal(), ['2026-01-01 import', '2026-01-01 reversal']);
});

test('the day of the opening is locked: back today inside the same year, and the answer names both days', () => {
  const m = migrate('2026-02-05', '2026-01-31', WITH_RESULT);
  m.must('lock_period', { period: '2026-01', kind: 'soft' }, 'studio');
  m.go('2026-04-10');
  const back = m.rollback();
  assert.equal(back.ok, true, JSON.stringify(back));
  assert.deepEqual(back.reversedLate, { openingDate: '2026-01-31', reversalDate: '2026-04-10' });
  assert.deepEqual(m.journal(), ['2026-01-31 import', '2026-04-10 reversal']);
  assert.equal(m.profit('2026'), 0);
});

test('the day of the opening is locked and today lies in another year: refused, nothing written', () => {
  const m = migrate('2026-12-20', '2026-12-01', WITH_RESULT);
  m.must('lock_period', { period: '2026-12', kind: 'soft' }, 'studio');
  m.go('2027-01-09');
  const back = m.rollback();
  assert.equal(back.error, 'period_locked', JSON.stringify(back));
  assert.deepEqual(m.journal(), ['2026-12-01 import']);
  assert.equal(m.step(), 'committed');
  m.must('unlock_period', { period: '2026-12' }, 'studio');
  assert.equal(m.rollback().ok, true, 'open again, it goes back');
  assert.deepEqual([m.profit('2026'), m.profit('2027')], [0, 0]);
});

test('the year of the opening is closed: refused, nothing written', () => {
  const m = migrate('2026-10-05', '2026-10-01', AFTER_CLOSE);
  m.go('2027-01-20');
  m.must('close_year', { year: '2026' }, 'studio');
  const before = m.journal();
  const back = m.rollback();
  assert.equal(back.error, 'period_locked', JSON.stringify(back));
  assert.deepEqual(m.journal(), before);
  assert.equal(m.step(), 'committed');
});

test('a Storno by hand in the next year still leaves the opening in its own: refused, with the way out, which works', () => {
  const m = migrate('2026-12-20', '2026-12-01', WITH_RESULT);
  m.go('2027-01-09');
  const entry = m.db.prepare("SELECT id FROM journal_entry WHERE source = 'import'").get().id;
  const byHand = m.must('reverse_entry', { entryId: entry }, 'studio');
  const back = m.rollback();
  assert.equal(back.error, 'opening_reversed_in_another_year', JSON.stringify(back));
  assert.deepEqual([back.openingDate, back.reversalDate, back.reversalId], ['2026-12-01', '2027-01-09', byHand.reversalId]);
  assert.equal(m.step(), 'committed');
  const second = m.must('reverse_entry', { entryId: byHand.reversalId, date: '2027-01-09' }, 'studio');
  m.must('settings_set', { key: 'ledger.reverse_before_entry', value: 'allow' }, 'studio');
  m.must('reverse_entry', { entryId: second.reversalId, date: '2026-12-01' }, 'studio');
  const done = m.rollback();
  assert.equal(done.ok, true, JSON.stringify(done));
  assert.deepEqual([m.profit('2026'), m.profit('2027')], [0, 0]);
});

test('a Storno by hand in the same year is enough', () => {
  const m = migrate('2026-10-05', '2026-10-01', WITH_RESULT);
  m.go('2026-11-02');
  m.must('reverse_entry', { entryId: m.db.prepare("SELECT id FROM journal_entry WHERE source = 'import'").get().id }, 'studio');
  assert.equal(m.rollback().ok, true);
  assert.equal(m.journal().length, 2);
});

test('a lock on the cutover date names what can be done about it', () => {
  const open = migrate('2027-01-05', '2026-12-31', WITH_RESULT, (w) => w.must('lock_period', { period: '2026-12', kind: 'soft' }, 'studio'));
  assert.equal(open.committed.error, 'period_locked');
  assert.match(open.committed.remedy, /open the month/);
  assert.deepEqual(open.journal(), []);
});

test('an approval given before the update is asked again', () => {
  const m = migrate('2026-10-05', '2026-10-01', WITH_RESULT, undefined, (w) => {
    // The hash of the very same check, in the version of today and in the one from before.
    const check = w.db.prepare('SELECT against, controls FROM migration_check WHERE step_id = ? AND check_hash = ?').get(w.stepId, w.checkHash);
    const files = w.db.prepare('SELECT file_id AS fileId, sha256, as_at AS asAt FROM migration_source_file WHERE plan_id = ?').all(w.planId).map((f) => ({ ...f }));
    const controls = JSON.parse(check.controls).map(({ kind, scope, declaredMinor, computedMinor, status, waiverReason }) => ({ kind, scope, declaredMinor, computedMinor, status, waiverReason }));
    const hash = (v) => sha256Canonical({ v, planId: w.planId, stepId: w.stepId, against: check.against, cutoverDate: '2026-10-01', files, controls });
    assert.equal(hash(2), w.checkHash, 'this is how the check is hashed');
    w.db.prepare('UPDATE migration_approval SET check_hash = ? WHERE step_id = ?').run(hash(1), w.stepId);
  });
  assert.equal(m.committed.staged, true, JSON.stringify(m.committed));
  assert.deepEqual(m.journal(), []);
});

test('a plan taken back twice still checks clean against the books, and its trail keeps every load', () => {
  const m = migrate('2026-10-05', '2026-10-01', WITH_RESULT);
  const live = () => m.must('migration_check_step', { planId: m.planId, stepId: m.stepId, against: 'live' });
  const count = () => live().controls.filter((c) => c.kind === 'row_count').map((c) => `${c.status} ${c.computedMinor}`);
  assert.deepEqual(count(), ['passed 4']);
  for (let round = 1; round <= 2; round += 1) {
    assert.equal(m.rollback().ok, true);
    m.must('migration_trial_load_step', { planId: m.planId, stepId: m.stepId });
    const again = m.commit();
    assert.equal(again.ok, true, `round ${round}: ${JSON.stringify(again)}`);
    assert.deepEqual(count(), ['passed 4'], `round ${round}`);
    // `source_as_at` cannot say anything about a file without a date of its own.
    assert.deepEqual(live().controls.filter((c) => c.status !== 'passed').map((c) => c.kind), ['source_as_at']);
    assert.equal(live().diverged, false);
  }
  assert.equal(m.db.prepare('SELECT COUNT(*) AS n FROM migration_step_row WHERE step_id = ?').get(m.stepId).n, 12);
});

test('the way out follows the reason of the lock, not its kind', () => {
  const hard = migrate('2027-01-05', '2026-12-31', WITH_RESULT, (w) => w.must('lock_period', { period: '2026-12', kind: 'hard' }, 'studio'));
  assert.match(hard.committed.remedy, /open the month/, 'a person locked it, a person opens it');
  const filed = migrate('2027-01-05', '2026-12-31', WITH_RESULT);
  filed.db.prepare("INSERT INTO period_lock (workspace_id, period, kind, locked_at, locked_by, reason) SELECT id, '2026-12', 'hard', '2027-01-06T09:00:00.000Z', 'user', 'year_close' FROM workspace").run();
  const back = filed.rollback();
  assert.equal(back.error, 'period_locked');
  assert.match(back.remedy, /leave the step committed/);
  const early = migrate('2027-01-05', '2027-01-01', WITH_RESULT);
  assert.match(early.committed.remedy, /cutover date 2026-12-31/);
});

test('the business year decides, not the calendar year', () => {
  const lockMonth = (m, period) => m.must('lock_period', { period, kind: 'soft' }, 'studio');
  // From July: December and January lie in one year, June and July do not.
  const inside = migrate('2026-12-20', '2026-12-01', WITH_RESULT, undefined, undefined, '07-01');
  lockMonth(inside, '2026-12');
  inside.go('2027-01-09');
  assert.deepEqual(inside.rollback().reversedLate, { openingDate: '2026-12-01', reversalDate: '2027-01-09' });
  const across = migrate('2026-06-20', '2026-06-15', WITH_RESULT, undefined, undefined, '07-01');
  lockMonth(across, '2026-06');
  across.go('2026-07-09');
  assert.equal(across.rollback().error, 'period_locked');
  assert.deepEqual(across.journal(), ['2026-06-15 import']);
});

test('a Storno by hand dated in the year before the opening is no way back', () => {
  const m = migrate('2027-01-05', '2027-01-01', AFTER_CLOSE);
  m.must('settings_set', { key: 'ledger.reverse_before_entry', value: 'allow' }, 'studio');
  m.must('reverse_entry', { entryId: m.db.prepare("SELECT id FROM journal_entry WHERE source = 'import'").get().id, date: '2026-12-31' }, 'studio');
  assert.equal(m.rollback().error, 'opening_reversed_in_another_year');
  assert.equal(m.step(), 'committed');
});
