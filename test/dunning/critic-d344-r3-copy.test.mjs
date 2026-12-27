/**
 * Independent critic of D344 part 2, round 3: a masked copy of a book that holds a changed run. SYNTHETIC BY CONSTRUCTION.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createBackup, restoreBackup, RESTORE_OR_IMPORT } from '../../dist/core/data/portability.js';
import { applySanitization } from '../../dist/core/landscape/sanitize.js';
import { book, must } from '../debtors/case-support.mjs';

test('FINDING: a masked copy: no typed word is left, and the run, its edits and what was taken out still read', () => {
  for (const level of ['pseudonymize', 'structure_synthetic']) {
    const w = book();
    w.policy([{ daysOverdue: 5, feeMinor: 2000 }, { daysOverdue: 10 }, { daysOverdue: 30 }]);
    const nord = w.customer('Nord');
    const [a, b] = [w.invoice(nord), w.invoice(nord)];
    const { runId } = must(w.act('propose_dunning_run'));
    const reason = 'Nord liegt im Spital';
    must(w.act('dunning_run_edit', { runId, debtorId: nord, letterText: reason }));
    must(w.act('dunning_run_edit', { runId, documentId: a, feeMinor: 700, reason }));
    must(w.act('dunning_run_exclude', { runId, documentId: b, reason }));
    must(w.act('extend_invoice_due_date', { documentId: b, newDueDate: '2026-06-03', reason }));
    must(w.act('record_held_back', { documentId: a, amountMinor: 900, reasonCode: 'other', note: reason }));
    // As `landscape/copy.ts` does it: the append-only triggers stand aside while the copy is masked.
    const guards = w.store.db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND sql LIKE '%RAISE%ABORT%'").all();
    for (const t of guards) w.store.db.exec(`DROP TRIGGER "${t.name}"`);
    applySanitization(w.store.db, { level, workspaceIds: [w.workspaceId] });
    for (const t of guards) w.store.db.exec(t.sql);
    for (const table of ['dunning_run_edit', 'dunning_item', 'invoice_due_extension', 'invoice_held_back']) {
      assert.ok(!JSON.stringify(w.store.db.prepare(`SELECT * FROM ${table}`).all()).includes('Spital'), `${level}: ${table}`);
    }
    const run = must(w.call('get_dunning_run', { runId }), level);
    const factor = level === 'pseudonymize' ? 1 : 7;
    assert.equal(run.items[0].feeMinor, 700 * factor);
    assert.deepEqual(run.takenOut.map((t) => [t.documentId, t.level]), [[b, 1]], `${level}: what was taken out`);
    assert.deepEqual(run.edits.filter((e) => e.kind === 'fee').map((e) => e.newValue), [700 * factor], `${level}: the fee in the record`);
    assert.equal(must(w.call('list_held_back', {})).heldBack[0].amountMinor, 900 * factor);
  }
});

test('a backup restored beside the original: agreements, amounts held back, the edits of a run and of a discarded one', (t) => {
  const w = book();
  w.policy([{ daysOverdue: 5, feeMinor: 2000 }, { daysOverdue: 10 }, { daysOverdue: 30 }]);
  w.set('dunning.allow_level_skip', true);
  const nord = w.customer('Nord');
  const [a, b] = [w.invoice(nord), w.invoice(nord)];
  const gone = must(w.act('propose_dunning_run'));
  must(w.act('dunning_run_edit', { runId: gone.runId, documentId: a, feeMinor: 1 }));
  must(w.act('discard_dunning_run', { runId: gone.runId }));
  w.at('2026-06-11');
  const { runId } = must(w.act('propose_dunning_run'));
  must(w.act('dunning_run_edit', { runId, documentId: a, level: 2, reason: 'Rief an' }));
  must(w.act('dunning_run_exclude', { runId, documentId: b }));
  must(w.act('extend_invoice_due_date', { documentId: b, newDueDate: '2026-06-03', reason: 'Rief an' }));
  must(w.act('record_held_back', { documentId: a, amountMinor: 900, reasonCode: 'other', note: 'Kratzer' }));
  const backupDir = mkdtempSync(join(tmpdir(), 'critic-r3-'));
  t.after(() => rmSync(backupDir, { recursive: true, force: true }));
  const deps = { ...w.deps, backupDir };
  const made = must(createBackup(deps, { workspaceId: w.workspaceId, idempotencyKey: 'bk' }), 'backup');
  const { workspaceId } = must(restoreBackup({ copyAuthority: RESTORE_OR_IMPORT, ...deps }, { source: made.artifactRef, newWorkspaceName: 'Kopie AG', confirmed: true }), 'restore');
  const there = (verb, input = {}) => must(w.act(verb, { workspaceId, ...input }), verb);
  const copy = there('list_dunning_runs').runs[0];
  const run = there('get_dunning_run', { runId: copy.runId ?? copy.id });
  assert.deepEqual(run.edits.map((e) => [e.kind, e.newValue]), [['level', 2], ['fee', 0], ['taken_out', null]]);
  assert.equal(run.takenOut.length, 1);
  const [note] = there('list_held_back').heldBack;
  there('settle_held_back', { heldBackId: note.heldBackId, outcome: 'paid' });
  assert.equal(must(w.call('list_held_back')).heldBack.length, 1, 'the original keeps its own');
  there('dunning_run_exclude', { runId: run.runId, documentId: run.takenOut[0].documentId, putBack: true });
  const issued = there('issue_dunning_run', { runId: run.runId, confirmed: true });
  assert.deepEqual(issued.items.map((i) => i.level).sort(), [1, 2], 'the level a person chose goes out in the copy too');
  assert.equal(must(w.call('get_dunning_run', { runId })).status, 'proposed');
});
