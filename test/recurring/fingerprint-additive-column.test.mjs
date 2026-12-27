// @ts-nocheck
/**
 * D00 S1: THE A12 FINGERPRINT TOLERATES AN ADDED NULLABLE COLUMN (the upgrade test).
 *
 * An auto-issuing schedule's waiting draft (its period was locked) carries the fingerprint the tick recorded.
 * The fingerprint covered EVERY column, so an additive migration that put a new NULL column on
 * `document_line` (`revenue_account_id` on 22.11.2026, `filled_from_item_at` in S1) changed the digest of a
 * draft nobody touched, and the tick left it as `draft_diverged` after the unlock. Now a fingerprint is written
 * over the non-null keys only, and the tick accepts a stored one that matches either form, so:
 *  - a draft fingerprinted BEFORE S1 (full form, without the new column) still auto-issues after the upgrade;
 *  - so does one fingerprinted before `revenue_account_id` existed;
 *  - an edit of that draft is still caught (the tolerance never hides a changed value);
 *  - the fingerprint written now ignores NULL keys.
 *
 * Synthetic data only.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

import { getAction } from '../../dist/api/registry.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

const human = (deps, name, input) => getAction(name).run({ ...deps, actor: 'studio' }, input);
const EXCLUDED = new Set(['status', 'number', 'posted_entry_id', 'issue_date', 'due_date', 'sent_to_email', 'draft_version']);

/**
 * The columns added after S1, which a pre-S1 fingerprint never saw: D00 S4a's `set_basis`, Verkauf's (D232)
 * `supply_period_end`, `optional`, `source_line_position` and the document's `accepted_selection`.
 */
const AFTER_S1 = ['set_basis', 'supply_period_end', 'optional', 'source_line_position', 'accepted_selection'];

/** The digest as the tick computed it before S1: every key, NULLs included, minus `missing` line columns. */
function preS1Fingerprint(deps, workspaceId, documentId, missing) {
  const doc = deps.store.db.prepare('SELECT * FROM document WHERE workspace_id = ? AND id = ?').get(workspaceId, documentId);
  const lines = deps.store.db.prepare('SELECT * FROM document_line WHERE workspace_id = ? AND document_id = ? ORDER BY position, rowid').all(workspaceId, documentId);
  const canonical = (o, drop) => Object.keys(o).filter((k) => !drop(k)).sort().map((k) => [k, o[k]]);
  const payload = JSON.stringify({
    document: canonical(doc, (k) => EXCLUDED.has(k) || missing.includes(k)),
    lines: lines.map((l) => canonical(l, (k) => k === 'id' || missing.includes(k))),
  });
  return createHash('sha256').update(payload).digest('hex');
}

function nonNullFingerprint(deps, workspaceId, documentId) {
  const doc = deps.store.db.prepare('SELECT * FROM document WHERE workspace_id = ? AND id = ?').get(workspaceId, documentId);
  const lines = deps.store.db.prepare('SELECT * FROM document_line WHERE workspace_id = ? AND document_id = ? ORDER BY position, rowid').all(workspaceId, documentId);
  const canonical = (o, drop) => Object.keys(o).filter((k) => !drop(k) && o[k] !== null).sort().map((k) => [k, o[k]]);
  const payload = JSON.stringify({ document: canonical(doc, (k) => EXCLUDED.has(k)), lines: lines.map((l) => canonical(l, (k) => k === 'id')) });
  return createHash('sha256').update(payload).digest('hex');
}

/** A schedule whose first occurrence waits out a lock: returns its waiting draft. */
function waitingDraft() {
  const deps = freshDeps();
  const { workspaceId } = mintWorkspace(deps);
  assert.equal(human(deps, 'vat_seed_defaults', { workspaceId }).ok, true);
  assert.equal(human(deps, 'set_vat_method', { workspaceId, vatMethod: 'effektiv', vatAccounting: 'soll' }).ok, true);
  const abo = human(deps, 'create_contact', { workspaceId, partyRole: 'customer', name: 'Gärtnerei Lindenhof', idempotencyKey: 'c-abo' });
  const created = human(deps, 'create_recurring_schedule', {
    workspaceId,
    contactId: abo.contact.id,
    lines: [{ description: 'Gartenpflege Abo', unitPriceMinor: 25000, taxCode: 'UST81' }],
    interval: 'monthly',
    anchorDate: '2026-07-16',
    dueDays: 30,
    autoIssue: true,
    idempotencyKey: 'h-sched',
  });
  assert.equal(created.ok, true, JSON.stringify(created));
  assert.equal(human(deps, 'lock_period', { workspaceId, period: '2026-07', kind: 'soft', idempotencyKey: 'h-lock' }).ok, true);
  const waiting = human(deps, 'run_due_recurring', { workspaceId }).results[0];
  assert.equal(waiting.outcome, 'skipped_locked', JSON.stringify(waiting));
  return { deps, workspaceId, documentId: waiting.documentId };
}

const recorded = (deps, workspaceId, documentId) =>
  deps.store.db.prepare('SELECT draft_fingerprint AS f FROM recurring_run_log WHERE workspace_id = ? AND document_id = ? AND draft_fingerprint IS NOT NULL').get(workspaceId, documentId).f;
const plantRecorded = (deps, workspaceId, documentId, f) =>
  deps.store.db.prepare('UPDATE recurring_run_log SET draft_fingerprint = ? WHERE workspace_id = ? AND document_id = ? AND draft_fingerprint IS NOT NULL').run(f, workspaceId, documentId);
const unlockAndTick = (deps, workspaceId) => {
  assert.equal(human(deps, 'unlock_period', { workspaceId, period: '2026-07', idempotencyKey: 'h-unlock' }).ok, true);
  return human(deps, 'run_due_recurring', { workspaceId }).results[0];
};

test('the fingerprint written now covers the non-null keys only', () => {
  const { deps, workspaceId, documentId } = waitingDraft();
  const f = recorded(deps, workspaceId, documentId);
  assert.equal(f, nonNullFingerprint(deps, workspaceId, documentId));
  assert.notEqual(f, preS1Fingerprint(deps, workspaceId, documentId, []), 'not the full form');
  assert.equal(unlockAndTick(deps, workspaceId).outcome, 'issued');
  deps.store.close();
});

test('UPGRADE: a draft fingerprinted before S1 (no filled_from_item_at column) still auto-issues', () => {
  const { deps, workspaceId, documentId } = waitingDraft();
  plantRecorded(deps, workspaceId, documentId, preS1Fingerprint(deps, workspaceId, documentId, ['filled_from_item_at', ...AFTER_S1]));
  const after = unlockAndTick(deps, workspaceId);
  assert.equal(after.outcome, 'issued', JSON.stringify(after));
  assert.equal(deps.store.db.prepare('SELECT status FROM document WHERE id = ?').get(documentId).status, 'issued');
  deps.store.close();
});

test('UPGRADE: a draft fingerprinted before revenue_account_id existed still auto-issues (the 22.11. break, repaired)', () => {
  const { deps, workspaceId, documentId } = waitingDraft();
  plantRecorded(deps, workspaceId, documentId, preS1Fingerprint(deps, workspaceId, documentId, ['filled_from_item_at', 'revenue_account_id', ...AFTER_S1]));
  assert.equal(unlockAndTick(deps, workspaceId).outcome, 'issued');
  deps.store.close();
});

test('the tolerance hides no edit: a pre-S1 fingerprint of a draft edited during the lock is still draft_diverged', () => {
  const { deps, workspaceId, documentId } = waitingDraft();
  plantRecorded(deps, workspaceId, documentId, preS1Fingerprint(deps, workspaceId, documentId, ['filled_from_item_at', ...AFTER_S1]));
  const edited = human(deps, 'update_document', {
    workspaceId,
    documentId,
    patch: { lines: [{ description: 'Gartenpflege Abo', unitPriceMinor: 99000, taxCode: 'UST81', supplyDate: '2026-07-16' }] },
  });
  assert.equal(edited.ok, true, JSON.stringify(edited));
  const after = unlockAndTick(deps, workspaceId);
  assert.equal(after.error, 'draft_diverged', JSON.stringify(after));
  deps.store.close();
});

test('a value cleared to NULL during the lock is still caught by the non-null form', () => {
  const { deps, workspaceId, documentId } = waitingDraft();
  deps.store.db.prepare('UPDATE document_line SET tax_code = NULL WHERE document_id = ?').run(documentId);
  const after = unlockAndTick(deps, workspaceId);
  assert.equal(after.error, 'draft_diverged', JSON.stringify(after));
  deps.store.close();
});

test('A10 D315: a text put on the waiting draft is an edit; the stored version alone is not', () => {
  {
    const { deps, workspaceId, documentId } = waitingDraft();
    const edited = human(deps, 'document_edit', { workspaceId, documentId, ops: [{ op: 'part_add', place: 'foot', part: { kind: 'text', body: 'Bitte vor Ort melden' } }], idempotencyKey: 'h-text' });
    assert.equal(edited.ok, true, JSON.stringify(edited));
    const after = unlockAndTick(deps, workspaceId);
    assert.equal(after.error, 'draft_diverged', JSON.stringify(after));
    deps.store.close();
  }
  {
    const { deps, workspaceId, documentId } = waitingDraft();
    const edited = human(deps, 'document_edit', { workspaceId, documentId, ops: [{ op: 'part_add', place: 'foot', part: { kind: 'text', body: 'Bitte vor Ort melden' } }], idempotencyKey: 'h-text' });
    const back = human(deps, 'document_undo', { workspaceId, documentId, revisionId: edited.revisionId, idempotencyKey: 'h-undo' });
    assert.equal(back.document.draftVersion, 3, JSON.stringify(back));
    assert.equal(unlockAndTick(deps, workspaceId).outcome, 'issued');
    deps.store.close();
  }
});
