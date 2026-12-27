// @ts-nocheck
/**
 * A12 US-A12.38, vat-day-design.md part 3: a document made by a Serie keeps which periods it covers, written once. Whatever a
 * person changes on the Serie while the draft waits, the run settles what stands on the paper, no period is billed twice and
 * none is settled that is on no invoice; coming runs, preview and dry run say the same. Synthetic book.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createBackup, restoreBackup, RESTORE_OR_IMPORT } from '../../dist/core/data/portability.js';
import { recurringAttentionProvider } from '../../dist/core/recurring/attentionProvider.js';
import { keepCover } from '../../dist/core/recurring/draftPeriods.js';
import { recurringYearEndAccruals } from '../../dist/core/recurring/yearEnd.js';
import { seriesReaching } from '../../dist/core/recurring/recurring.js';
import { wiredContext } from '../../dist/api/registry.js';
import { call, world, serie, tick, settled, runs, scheduleRow, setSetting, on, linesOf } from './w2-support.mjs';

let n = 0;
const key = () => `dp${++n}`;
const send = (w, name, input) => call(w.deps, name, { workspaceId: w.workspaceId, ...input });
const must = (w, name, input) => {
  const res = send(w, name, input);
  assert.equal(res.ok, true, `${name}: ${JSON.stringify(res)}`);
  return res;
};
const patch = (w, s, p) => must(w, 'update_recurring_schedule', { scheduleId: s.id, patch: p });
const close = (w, period) => must(w, 'close_month', { period, idempotencyKey: key() });
const reopen = (w, period) => must(w, 'reopen_month', { period, idempotencyKey: key() });
const cancel = (w, documentId) => must(w, 'transition_document', { documentId, to: 'cancelled', idempotencyKey: key() });
const issue = (w, documentId, day) => must({ ...w, deps: on(w, day) }, 'issue_invoice', { invoiceId: documentId, idempotencyKey: key() });
const kept = (w, s) => w.deps.store.db.prepare('SELECT period_key AS period, head_key AS head, document_id AS doc FROM recurring_draft_period WHERE workspace_id = ? AND schedule_id = ? ORDER BY period_key').all(w.workspaceId, s.id);
const upcoming = (w, s) => must(w, 'get_recurring_schedule', { scheduleId: s.id }).upcoming;
/** Every period on an invoice of the book, once per line. */
const onPaper = (w) => w.deps.store.db.prepare("SELECT l.supply_date FROM document_line l JOIN document d ON d.id = l.document_id WHERE d.workspace_id = ? AND d.type = 'invoice' ORDER BY l.supply_date").pluck().all(w.workspaceId);
const billed = (w, s) => settled(w, s.id).filter((r) => ['drafted', 'issued'].includes(r.outcome)).map((r) => r.period_key);

/** A Serie that issues by itself and bills three months ahead, July locked, its draft (July, August, September) waiting. */
function waiting(seed, more = {}) {
  const w = world(seed);
  setSetting(w, 'recurring.prebill', 'on');
  const s = serie(w, { anchorDate: '2026-07-01', autoIssue: true, prebillPeriods: 3, ...more });
  close(w, '2026-07');
  const [first] = tick(w, '2026-07-16').results;
  assert.equal(first.outcome, 'skipped_locked', JSON.stringify(first));
  return { w, s, documentId: first.documentId };
}
const Q3 = ['2026-07-01', '2026-08-01', '2026-09-01'];

test('the periods of a draft are written with it, once, the first one named', () => {
  const { w, s, documentId } = waiting('kept');
  assert.deepEqual(kept(w, s), Q3.map((period) => ({ period, head: '2026-07-01', doc: documentId })));
  tick(w, '2026-07-17');
  assert.equal(kept(w, s).length, 3);
});

for (const [what, act] of [
  ['one period ahead instead of three', (w, s) => patch(w, s, { prebillPeriods: 1 })],
  ['five instead of three', (w, s) => patch(w, s, { prebillPeriods: 5 })],
  ['billing ahead switched off', (w) => setSetting(w, 'recurring.prebill', 'off')],
  ['an end day after the first period', (w, s) => patch(w, s, { endDate: '2026-07-31' })],
  ['two runs at most', (w, s) => patch(w, s, { maxOccurrences: 2 })],
  ['billed in arrears', (w, s) => patch(w, s, { billingTiming: 'arrears' })],
  ['a new price from August', (w, s) => must(w, 'update_recurring_schedule', { scheduleId: s.id, effectiveFrom: '2026-08-01', patch: { lines: [{ description: 'Gartenpflege', unitPriceMinor: 50000, taxCode: 'UST81' }] } })],
  ['nothing', () => {}],
]) {
  test(`the draft waits, ${what}: the three periods on it settle, once, as the dry run and the list say`, () => {
    const { w, s, documentId } = waiting(`w-${what}`);
    act(w, s);
    const day = what === 'billed in arrears' ? '2026-08-16' : '2026-07-20';
    const [dry] = tick(w, day, { dryRun: true }).results;
    assert.deepEqual([dry.waiting, dry.documentId, dry.prebilledPeriods], [true, documentId, Q3]);
    assert.deepEqual(upcoming(w, s)[0].prebilledPeriods, Q3);
    reopen(w, '2026-07');
    tick(w, day);
    assert.deepEqual(settled(w, s.id).map((r) => [r.period_key, r.outcome, r.document_id]), Q3.map((p) => [p, 'issued', documentId]));
    tick(w, '2026-12-16');
    const paper = onPaper(w);
    assert.deepEqual(paper, [...new Set(paper)], 'no period twice');
    assert.deepEqual(billed(w, s), paper, 'what is settled is what stands on an invoice');
  });
}

test('a period on a waiting draft is not skipped beside it, nor one on an invoice that went out; a later one is', () => {
  const { w, s, documentId } = waiting('skip');
  const skip = (period) => send(w, 'skip_recurring_period', { scheduleId: s.id, period, reason: 'Ferien', idempotencyKey: key() });
  for (const period of Q3) {
    const res = skip(period);
    assert.deepEqual([res.error, res.reason, res.documentId, res.wayOut], ['invalid_state', 'draft_waiting', documentId, 'cancel_document']);
  }
  reopen(w, '2026-07');
  issue(w, documentId, '2026-07-18');
  const res = skip('2026-08-01');
  assert.deepEqual([res.error, res.reason, res.documentId], ['invalid_state', 'period_settled', documentId]);
  assert.equal(skip('2026-10-01').ok, true);
  assert.equal(scheduleRow(w, s.id).skip_requests.includes('2026-08-01'), false);
});

test('a discarded draft takes its three periods with it, whatever the Serie says by then', () => {
  const { w, s, documentId } = waiting('gone');
  patch(w, s, { prebillPeriods: 1 });
  cancel(w, documentId);
  assert.deepEqual(kept(w, s).map((r) => r.doc), [null, null, null]);
  const dry = tick(w, '2026-07-20', { dryRun: true }).results.map((r) => [r.periodKey, r.outcome]);
  const run = tick(w, '2026-07-20').results.map((r) => [r.periodKey, r.outcome]);
  assert.deepEqual([dry, run], [Q3.map((p) => [p, 'discarded']), Q3.map((p) => [p, 'discarded'])]);
  assert.deepEqual(onPaper(w), []);
});

for (const [what, act, outcome] of [
  ['waits', () => {}, 'drafted'],
  ['was issued', (w, id) => issue(w, id, '2026-07-18'), 'issued'],
  ['was discarded', (w, id) => cancel(w, id), 'discarded'],
]) {
  test(`the rhythm is moved past the first period while its draft ${what}: the periods on it follow it, none is billed again`, () => {
    const { w, s, documentId } = waiting(`moved-${what}`);
    reopen(w, '2026-07');
    act(w, documentId);
    patch(w, s, { anchorDate: '2026-08-01' });
    assert.equal(scheduleRow(w, s.id).next_run_date, '2026-08-01');
    const dry = tick(w, '2026-09-16', { dryRun: true }).results.map((r) => [r.periodKey, r.outcome]);
    const run = tick(w, '2026-09-16').results.map((r) => [r.periodKey, r.outcome]);
    assert.deepEqual([dry, run], [[['2026-08-01', outcome], ['2026-09-01', outcome]], [['2026-08-01', outcome], ['2026-09-01', outcome]]]);
    if (outcome === 'drafted') assert.equal(must(w, 'get_document', { documentId }).document.status, 'draft', 'a person has it: no run issues it');
    assert.equal(JSON.parse(runs(w, s.id).at(-1).note).prebilledWith, '2026-07-01');
    // Set back: July is settled with its own document, October is the next one billed.
    tick(w, '2026-10-16');
    assert.deepEqual(onPaper(w), [...(outcome === 'discarded' ? [] : Q3), '2026-10-01', '2026-11-01', '2026-12-01']);
  });
}

test('paused and resumed with «skip» while a draft waits: the periods it bills ahead go out on no second invoice', () => {
  const { w, s, documentId } = waiting('resume');
  must(w, 'pause_recurring_schedule', { scheduleId: s.id });
  must({ ...w, deps: on(w, '2026-07-20') }, 'resume_recurring_schedule', { scheduleId: s.id, missed: 'skip', reason: 'Betriebsferien' });
  reopen(w, '2026-07');
  tick(w, '2026-09-16');
  assert.deepEqual(settled(w, s.id).map((r) => [r.period_key, r.outcome, r.document_id]), [['2026-07-01', 'skipped', null], ['2026-08-01', 'drafted', documentId], ['2026-09-01', 'drafted', documentId]]);
  assert.deepEqual(onPaper(w), Q3);
});

test('billing ahead stops before a period that stands on a waiting draft already', () => {
  const w = world('before');
  setSetting(w, 'recurring.prebill', 'on');
  const s = serie(w, { interval: 'weekly', anchorDate: '2026-07-08', autoIssue: true, prebillPeriods: 3 });
  close(w, '2026-07');
  tick(w, '2026-07-01', { until: '2026-07-08', confirm: true });
  assert.deepEqual(onPaper(w), ['2026-07-08', '2026-07-15', '2026-07-22']);
  must({ ...w, deps: on(w, '2026-07-01') }, 'update_recurring_schedule', { scheduleId: s.id, patch: { anchorDate: '2026-07-01' } });
  tick(w, '2026-07-01');
  assert.deepEqual(kept(w, s).map((r) => [r.period, r.head]), [['2026-07-01', '2026-07-01'], ...['2026-07-08', '2026-07-15', '2026-07-22'].map((p) => [p, '2026-07-08'])]);
  reopen(w, '2026-07');
  tick(w, '2026-07-24');
  assert.deepEqual(billed(w, s), ['2026-07-01', '2026-07-08', '2026-07-15', '2026-07-22']);
  assert.deepEqual(onPaper(w), ['2026-07-01', '2026-07-08', '2026-07-15', '2026-07-22']);
});

/** The book as an older version left it: no rows, and before that no record of the last draft either. */
function olderBook(w, record) {
  w.deps.store.db.prepare('DELETE FROM recurring_draft_period').run();
  if (!record) w.deps.store.db.prepare('UPDATE recurring_schedule SET one_off_draft = NULL').run();
}

test('a draft of an older version: the record of the last draft or the run log says what it covers, also after a change of the Serie', () => {
  for (const record of [true, false]) {
    const { w, s, documentId } = waiting(`older-${record}`);
    olderBook(w, record);
    patch(w, s, { prebillPeriods: 1 });
    assert.equal(send(w, 'skip_recurring_period', { scheduleId: s.id, period: '2026-08-01', reason: 'x', idempotencyKey: key() }).ok, false);
    reopen(w, '2026-07');
    tick(w, '2026-07-20');
    assert.deepEqual(settled(w, s.id).filter((r) => r.document_id === documentId).map((r) => r.period_key), Q3);
  }
});

for (const record of [true, false]) for (const first of ['the update', 'the discard']) {
  test(`a draft of an older version ${record ? 'with' : 'without'} a record of it, ${first} first: its three periods stay discarded`, () => {
    const { w, s, documentId } = waiting(`od-${record}-${first}`);
    reopen(w, '2026-07');
    if (first === 'the update') olderBook(w, record);
    cancel(w, documentId);
    if (first === 'the discard') olderBook(w, record);
    assert.deepEqual(tick(w, '2026-07-20', { dryRun: true }).results.map((r) => [r.periodKey, r.outcome]), Q3.map((p) => [p, 'discarded']));
    tick(w, '2026-07-20');
    tick(w, '2026-08-16');
    tick(w, '2026-09-16');
    assert.deepEqual(settled(w, s.id).map((r) => [r.period_key, r.outcome]), Q3.map((p) => [p, 'discarded']));
    assert.deepEqual(onPaper(w), [], 'no invoice for a period that was discarded');
  });
}

test('an older book: a period settled alone gets no periods ahead when the start day comes back to it', () => {
  const w = world('settled-alone');
  setSetting(w, 'recurring.prebill', 'on');
  const s = serie(w, { anchorDate: '2026-07-01', autoIssue: true, prebillPeriods: 1 });
  close(w, '2026-07');
  tick(w, '2026-07-01');
  reopen(w, '2026-07');
  tick(w, '2026-07-01');
  const early = { ...w, deps: on(w, '2026-07-01') };
  patch(early, s, { prebillPeriods: 3 });
  patch(early, s, { anchorDate: '2026-08-01' });
  olderBook(w, false);
  patch(early, s, { anchorDate: '2026-07-01' });
  assert.equal(scheduleRow(w, s.id).next_run_date, '2026-07-01');
  for (const day of ['2026-07-02', '2026-08-02', '2026-09-02']) tick(w, day);
  assert.deepEqual(onPaper(w), ['2026-07-01', '2026-08-01', '2026-09-01', '2026-10-01']);
  assert.deepEqual(billed(w, s), onPaper(w));
});

test('an older book: a settled period whose record names its draft keeps the periods ahead, whatever the start day does since', () => {
  const { w, s } = waiting('settled-recorded');
  must(w, 'pause_recurring_schedule', { scheduleId: s.id });
  must({ ...w, deps: on(w, '2026-07-20') }, 'resume_recurring_schedule', { scheduleId: s.id, missed: 'skip', reason: 'Ferien' });
  tick(w, '2026-07-20');
  reopen(w, '2026-07');
  patch(w, s, { anchorDate: '2026-07-25' });
  olderBook(w, true);
  tick(w, '2026-07-26');
  patch(w, s, { anchorDate: '2026-08-01' });
  tick(w, '2026-10-02');
  const settledOnce = billed(w, s);
  assert.deepEqual(settledOnce, [...new Set(settledOnce)], 'no period is settled twice');
  for (const period of ['2026-08-01', '2026-09-01']) assert.equal(onPaper(w).filter((d) => d === period).length, 1, `${period} stands on one invoice`);
});

test('a Serie whose run stopped after its draft has run: the delete is refused with a way out', () => {
  const { w, s } = waiting('stopped');
  w.deps.store.db.prepare('DELETE FROM recurring_run_log WHERE schedule_id = ?').run(s.id);
  const res = send(w, 'delete_recurring_schedule', { scheduleId: s.id, idempotencyKey: key() });
  assert.deepEqual([res.ok, res.error, res.reason, res.wayOut], [false, 'invalid_state', 'has_runs', 'end_recurring_schedule']);
});

test('a draft only the record names is written down by the next change, also after the Serie has left it, so a person is asked', () => {
  const { w, s, documentId } = waiting('left');
  patch(w, s, { anchorDate: '2026-10-01' });
  olderBook(w, true);
  patch(w, s, { name: 'Garten' });
  assert.deepEqual(kept(w, s).map((r) => r.doc), [documentId, documentId, documentId]);
  assert.equal(attention(w).length, 1);
});

test('the rows of one company never answer for another', () => {
  const { w, s } = waiting('mine');
  w.deps.store.db.pragma('foreign_keys = OFF');
  w.deps.store.db.prepare("UPDATE recurring_draft_period SET workspace_id = 'ws_other'").run();
  w.deps.store.db.prepare("UPDATE recurring_schedule SET one_off_draft = '{}'").run();
  assert.equal(send(w, 'skip_recurring_period', { scheduleId: s.id, period: '2026-08-01', reason: 'x', idempotencyKey: key() }).ok, true, 'a foreign row holds nothing back');
  w.deps.store.db.prepare("UPDATE recurring_schedule SET one_off_draft = '{}'").run();
  w.deps.store.db.prepare('DELETE FROM recurring_draft_period').run();
  w.deps.store.db.prepare("UPDATE recurring_run_log SET workspace_id = 'ws_other'").run();
  patch(w, s, { name: 'Garten' });
  assert.deepEqual(kept(w, s), [], 'nor does the run log of another company');
});

// --- Books from a backup -----------------------------------------------------------------------------------------------

/** The company restored from a backup; `older` leaves what a version before the table wrote. */
function restored(w, day, { older, agentPowers }) {
  if (older) w.deps.store.db.prepare('DELETE FROM recurring_draft_period').run();
  const dir = mkdtempSync(join(tmpdir(), 'dp-'));
  try {
    const deps = { ...on(w, day), actor: 'user_1', backupDir: dir, copyAuthority: RESTORE_OR_IMPORT };
    const backup = createBackup(deps, { workspaceId: w.workspaceId, idempotencyKey: key() });
    assert.equal(backup.ok, true, JSON.stringify(backup));
    const back = restoreBackup(deps, { source: backup.artifactRef, newWorkspaceName: 'Kopie Lindenhof', confirmed: true, ...(agentPowers === undefined ? {} : { agentPowers }) });
    assert.equal(back.ok, true, JSON.stringify(back));
    return { ...w, workspaceId: back.workspaceId };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
const results = (w, day, opts) => tick(w, day, opts).results.map((r) => [r.periodKey, r.outcome, r.error ?? null]);

for (const older of [true, false]) {
  const from = older ? 'an older backup' : 'a backup';
  for (const [what, act] of [
    ['an end day after July', (w, s) => patch(w, s, { endDate: '2026-07-31' })],
    ['one period ahead', (w, s) => patch(w, s, { prebillPeriods: 1 })],
    ['a new price from August', (w, s) => must(w, 'update_recurring_schedule', { scheduleId: s.id, effectiveFrom: '2026-08-01', patch: { lines: [{ description: 'Gartenpflege', unitPriceMinor: 50000, taxCode: 'UST81' }] } })],
  ]) {
    test(`restored from ${from}, its draft discarded before, then ${what}: the discarded periods stay discarded`, () => {
      const { w, s, documentId } = waiting(`rd-${older}-${what}`);
      reopen(w, '2026-07');
      cancel(w, documentId);
      act(w, s);
      const r = restored(w, '2026-07-18', { older });
      const [dry] = tick(r, '2026-07-20', { dryRun: true }).results;
      assert.deepEqual([dry.outcome, dry.prebilledPeriods ?? Q3], ['discarded', Q3]);
      tick(r, '2026-07-20');
      assert.deepEqual(onPaper(r), [], 'no invoice for a period that was discarded');
      tick(r, '2026-10-16');
      assert.equal(onPaper(r).some((p) => Q3.includes(p)), false);
    });
  }

  test(`restored from ${from} while the draft waits: it is asked for, and no period stands on a second invoice`, () => {
    const { w } = waiting(`rw-${older}`);
    reopen(w, '2026-07');
    // The Serie was written by the agent: only with its rights as in the backup does it go on issuing by itself.
    const r = restored(w, '2026-07-18', { older, agentPowers: 'as_backup' });
    assert.deepEqual(results(r, '2026-07-20'), [['2026-07-01', 'failed', 'draft_diverged']]);
    assert.deepEqual(onPaper(r), Q3);
    const draft = r.deps.store.db.prepare("SELECT id FROM document WHERE workspace_id = ? AND status = 'draft'").pluck().get(r.workspaceId);
    issue(r, draft, '2026-07-20');
    tick(r, '2026-10-16');
    assert.deepEqual(onPaper(r), [...Q3, '2026-10-01', '2026-11-01', '2026-12-01']);
  });

  test(`restored from ${from} while the draft of a Serie the agent wrote waits: it stays a draft, and no period stands on a second invoice`, () => {
    const { w } = waiting(`rn-${older}`);
    reopen(w, '2026-07');
    const r = restored(w, '2026-07-18', { older });
    assert.deepEqual(results(r, '2026-07-20'), Q3.map((period) => [period, 'drafted', null]));
    const documents = () => r.deps.store.db.prepare('SELECT status FROM document WHERE workspace_id = ? ORDER BY rowid').pluck().all(r.workspaceId);
    assert.deepEqual([onPaper(r), documents()], [Q3, ['draft']]);
    tick(r, '2026-10-16');
    assert.deepEqual([onPaper(r), documents()], [[...Q3, '2026-10-01', '2026-11-01', '2026-12-01'], ['draft', 'draft']]);
  });
}

// --- Who is told ------------------------------------------------------------------------------------------------------

const attention = (w) => recurringAttentionProvider.list(wiredContext(w.deps, w.workspaceId), { limit: 20 }).filter((i) => i.reasonCode === 'draft_behind');

test('a draft the Serie has gone past asks for a person until it is issued or discarded; one that still waits for its run does not', () => {
  for (const done of [issue, (w, id) => cancel(w, id)]) {
    const { w, s, documentId } = waiting(`behind-${done === issue}`);
    assert.deepEqual(attention(w), []);
    must(w, 'pause_recurring_schedule', { scheduleId: s.id });
    must({ ...w, deps: on(w, '2026-07-20') }, 'resume_recurring_schedule', { scheduleId: s.id, missed: 'skip', reason: 'Betriebsferien' });
    reopen(w, '2026-07');
    tick(w, '2026-08-16');
    assert.deepEqual(attention(w).map((i) => [i.titleParams.period, i.deepLink]), [['2026-07-01', { route: '/recurring', params: { schedule: s.id } }]]);
    assert.equal(recurringAttentionProvider.count(wiredContext(w.deps, w.workspaceId)), recurringAttentionProvider.list(wiredContext(w.deps, w.workspaceId), { limit: 99 }).length);
    done(w, documentId, '2026-08-17');
    assert.deepEqual(attention(w), []);
  }
});

test('a draft waiting when its Serie ends asks for a person; the drafts a run makes for a person to look at do not', () => {
  const { w, s } = waiting('ended');
  must(w, 'end_recurring_schedule', { scheduleId: s.id });
  assert.equal(attention(w).length, 1);

  const other = world('looked-at');
  const o = serie(other, { anchorDate: '2026-07-01', autoIssue: true });
  for (const day of ['2026-07-02', '2026-08-02', '2026-09-02']) tick(other, day, { issue: 'never' });
  assert.deepEqual(settled(other, o.id).map((r) => r.outcome), ['drafted', 'drafted', 'drafted']);
  assert.deepEqual(attention(other), []);
});

test('a draft kept for a person to issue (no automatic issue) is no such item', () => {
  const { w, s } = waiting('by-hand');
  patch(w, s, { autoIssue: false });
  must(w, 'pause_recurring_schedule', { scheduleId: s.id });
  must({ ...w, deps: on(w, '2026-07-20') }, 'resume_recurring_schedule', { scheduleId: s.id, missed: 'skip', reason: 'Betriebsferien' });
  tick(w, '2026-08-16');
  assert.deepEqual(attention(w), []);
});

// --- What reads the periods -------------------------------------------------------------------------------------------

test('the coming runs and the VAT list look past a period on a waiting draft', () => {
  const { w, s } = waiting('readers');
  patch(w, s, { anchorDate: '2026-08-01' });
  const ctx = wiredContext(w.deps, w.workspaceId);
  assert.deepEqual(seriesReaching(ctx, '2026-08-15').map((r) => r.period), ['2026-10-01']);
  assert.equal(upcoming(w, s)[0].periodKey, '2026-10-01');
});

test('the year-end proposal defers a period billed ahead from the day its invoice went out, also one the Serie follows later', () => {
  const w = world('year-end');
  setSetting(w, 'recurring.prebill', 'on');
  setSetting(w, 'recurring.year_end_accrual', 'propose');
  const s = serie(w, { anchorDate: '2026-12-01', autoIssue: true, prebillPeriods: 3 });
  close(w, '2026-12');
  const [first] = tick(w, '2026-12-02').results;
  reopen(w, '2026-12');
  must({ ...w, deps: on(w, '2026-12-03') }, 'update_recurring_schedule', { scheduleId: s.id, patch: { anchorDate: '2027-01-01' } });
  const read = (day) => recurringYearEndAccruals(wiredContext(on(w, day), w.workspaceId), { closingDate: '2026-12-31' });
  assert.equal(read('2026-12-03').totalMinor, 0, 'a draft is no revenue');
  issue(w, first.documentId, '2026-12-04');
  const net = w.deps.store.db.prepare('SELECT line_total_minor FROM document_line WHERE workspace_id = ? AND document_id = ? LIMIT 1').pluck().get(w.workspaceId, first.documentId);
  for (const day of ['2026-12-05', '2027-03-05']) {
    if (day > '2027') tick(w, day);
    const own = read(day).proposals.filter((p) => p.documentId === first.documentId);
    assert.deepEqual(own.map((p) => [p.periodKey, p.amountMinor]), [['2027-01-01', net], ['2027-02-01', net]], day);
  }
});

// --- The one row per period -------------------------------------------------------------------------------------------

test('a period that is on a document takes no second one', () => {
  const { w, s, documentId } = waiting('twice');
  const ctx = wiredContext(w.deps, w.workspaceId);
  const before = kept(w, s);
  assert.equal(keepCover(ctx, s.id, documentId, ['2026-06-01', '2026-07-01']), false);
  assert.deepEqual(kept(w, s), before);
});

for (const met of [false, true]) {
  test(`somebody else's invoice under the key of a run${met ? ', met by a run while it was a draft,' : ''} settles that one period, never the ones ahead`, () => {
    const w = world(`foreign-${met}`);
    setSetting(w, 'recurring.prebill', 'on');
    const s = serie(w, { anchorDate: '2026-07-01', autoIssue: true, prebillPeriods: 3 });
    const other = must(w, 'create_document', { type: 'invoice', contactId: s.contactId, lines: [{ description: 'Etwas anderes', quantityMilli: 1000, unitPriceMinor: 1000, taxCode: 'UST81', supplyDate: '2026-07-01' }], idempotencyKey: `recurring:${s.id}:2026-07-01` });
    if (met) assert.deepEqual(results(w, '2026-07-02'), [['2026-07-01', 'failed', 'draft_diverged']]);
    issue(w, other.document.id, '2026-07-03');
    tick(w, '2026-07-16');
    assert.deepEqual(settled(w, s.id).map((r) => r.period_key), ['2026-07-01']);
    tick(w, '2026-08-16');
    assert.deepEqual(onPaper(w), ['2026-07-01', '2026-08-01', '2026-09-01', '2026-10-01']);
  });
}

// --- Random orders of acts --------------------------------------------------------------------------------------------

/** A small generator with a fixed seed, so a red order is the same order again. */
const dice = (seed) => () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
const DAY = 86400000;
const later = (day, days) => new Date(Date.parse(`${day}T00:00:00Z`) + days * DAY).toISOString().slice(0, 10);

test('random orders: no period stands on two invoices, and none is settled as billed that stands on none', () => {
  for (let seed = 1; seed <= 60; seed += 1) {
    const roll = dice(seed * 7919);
    const pick = (list) => list[Math.floor(roll() * list.length)];
    const w = world(`r${seed}`);
    setSetting(w, 'recurring.prebill', 'on');
    const s = serie(w, { anchorDate: '2026-07-01', interval: pick(['weekly', 'monthly']), autoIssue: roll() < 0.7, prebillPeriods: pick([1, 2, 3, 4]) });
    const said = [];
    const act = (name, run) => { said.push(name); run(); };
    const drafts = () => w.deps.store.db.prepare("SELECT id FROM document WHERE workspace_id = ? AND type = 'invoice' AND status = 'draft'").pluck().all(w.workspaceId);
    let day = '2026-07-02';
    let locked = false;
    for (let step = 0; step < 14; step += 1) {
      const now = { ...w, deps: on(w, day) };
      const sch = { scheduleId: s.id };
      pick([
        () => act(`tick ${day}`, () => tick(w, day)),
        () => act(`tick ${day}`, () => tick(w, day)),
        () => act('lock', () => { if (!locked) locked = send(now, 'close_month', { period: day.slice(0, 7), idempotencyKey: key() }).ok ? day.slice(0, 7) : false; }),
        () => act('open', () => { if (locked && send(now, 'reopen_month', { period: locked, idempotencyKey: key() }).ok) locked = false; }),
        () => act('ahead', () => send(now, 'update_recurring_schedule', { ...sch, patch: { prebillPeriods: pick([1, 2, 3, 5]) } })),
        () => act('switch', () => setSetting(w, 'recurring.prebill', pick(['on', 'off']))),
        () => act('rhythm', () => send(now, 'update_recurring_schedule', { ...sch, patch: { anchorDate: pick(['2026-07-01', '2026-07-08', '2026-08-01']) } })),
        () => act('interval', () => send(now, 'update_recurring_schedule', { ...sch, patch: { interval: pick(['weekly', 'monthly']) } })),
        () => act('skip', () => send(now, 'skip_recurring_period', { ...sch, period: later(scheduleRow(w, s.id).next_run_date, pick([0, 7, 14])), reason: 'x', idempotencyKey: key() })),
        () => act('pause', () => { send(now, 'pause_recurring_schedule', sch); send(now, 'resume_recurring_schedule', { ...sch, missed: pick(['skip', 'bill']), reason: 'x' }); }),
        () => act('issue', () => { const id = pick([...drafts(), undefined]); if (id) send(now, 'issue_invoice', { invoiceId: id, idempotencyKey: key() }); }),
        () => act('cancel', () => { const id = pick([...drafts(), undefined]); if (id) send(now, 'transition_document', { documentId: id, to: 'cancelled', idempotencyKey: key() }); }),
        () => act('later', () => { day = later(day, pick([3, 7, 20])); }),
      ])();
      const at = `seed ${seed}: ${said.join(', ')}`;
      const paper = onPaper(w);
      assert.deepEqual(paper, [...new Set(paper)], `no period twice, ${at}`);
      for (const r of settled(w, s.id)) {
        if (r.document_id !== null && r.outcome !== 'skipped') assert.ok(linesOf(w, r.document_id).some((l) => l.supply_date === r.period_key), `${r.period_key} stands on its invoice, ${at}`);
      }
    }
  }
});
