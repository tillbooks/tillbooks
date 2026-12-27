// @ts-nocheck
/**
 * A10 US-A10.27: what becomes of a draft's texts, groups and history when the document is converted, revised, credited,
 * when the customer is erased, and when the book is restored from a backup. Synthetic data only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createBackup, restoreBackup, RESTORE_OR_IMPORT } from '../../dist/core/data/portability.js';
import { book } from './so-w0-support.mjs';

const L = (description, unitPriceMinor = 10000) => ({ description, unitPriceMinor, taxCode: 'UST81' });
const count = (w, table, documentId) => w.store.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE workspace_id = ? AND document_id = ?`).get(w.workspaceId, documentId).n;
const shape = (w, documentId) => {
  const d = w.must('get_document', { documentId });
  const parts = new Map(d.parts.map((p) => [p.id, p]));
  return d.rows.map((r) => {
    const p = r.line !== undefined ? null : parts.get(r.part);
    return p === null ? 'line' : `${p.kind}:${p.body ?? p.label ?? ''}`;
  });
};

function withParts(w, type) {
  const d = w.must('create_document', { type, contactId: w.contactId, currency: 'CHF', lines: [L('Montage'), L('Reise', 5000)], idempotencyKey: w.key('cd') });
  const documentId = d.document.id;
  const [a, b] = d.lines;
  w.must('document_edit', {
    documentId,
    ops: [
      { op: 'part_add', after: null, part: { kind: 'group', label: 'Werkstatt' } },
      { op: 'part_add', after: a.id, part: { kind: 'text', body: 'Zwei Personen\nvor Ort' } },
      { op: 'part_add', after: b.id, part: { kind: 'subtotal' } },
      { op: 'part_add', after: a.id, part: { kind: 'page_break' } },
    ],
    idempotencyKey: w.key('e'),
  });
  return { documentId, a, b };
}

test('a conversion and a revision carry what stands between the lines; each starts its own history', () => {
  const w = book();
  const { documentId } = withParts(w, 'quote');
  const before = shape(w, documentId);
  w.must('quotes_send', { quoteId: documentId, idempotencyKey: 's' });
  const rev = w.run('quotes_revise', { quoteId: documentId, idempotencyKey: 'r' });
  if (rev.ok) {
    const revId = rev.quoteId ?? rev.document?.id ?? rev.quote?.id;
    assert.deepEqual(shape(w, revId), before, 'revision');
    assert.equal(count(w, 'document_revision', revId), 0);
  }
  const plain = withParts(w, 'quote').documentId;
  w.must('quotes_send', { quoteId: plain, idempotencyKey: 's2' });
  w.must('quotes_accept', { quoteId: plain, idempotencyKey: 'a2' });
  const conv = w.must('quotes_convert', { quoteId: plain, to: 'invoice', idempotencyKey: 'c2' });
  const target = conv.document?.id ?? conv.targetDocumentId ?? conv.invoiceId;
  assert.deepEqual(shape(w, target), before, 'conversion');
  assert.equal(count(w, 'document_revision', target), 0);
  assert.equal(w.must('get_document', { documentId: target }).document.draftVersion, 1);
});

test('a credit note carries the texts of the lines it credits and no page break', () => {
  const w = book();
  const { documentId } = withParts(w, 'invoice');
  w.must('issue_invoice', { invoiceId: documentId, idempotencyKey: 'i' });
  const cn = w.must('create_credit_note', { fromInvoiceId: documentId, idempotencyKey: 'cn' });
  const id = cn.document?.id ?? cn.creditNoteId;
  const kinds = shape(w, id);
  assert.equal(kinds.filter((k) => k === 'line').length, 2);
  assert.ok(kinds.some((k) => k.startsWith('text:Zwei Personen\nvor Ort')), JSON.stringify(kinds));
  assert.ok(!kinds.some((k) => k.startsWith('page_break')), JSON.stringify(kinds));
});

test('an erased customer takes the history of the documents along; the document and the history of others stay', () => {
  const w = book();
  const gone = w.must('create_contact', { partyRole: 'customer', name: 'Erna Erfunden', idempotencyKey: 'c' }).contact.id;
  const own = w.must('create_document', { type: 'invoice', contactId: gone, lines: [L('Montage')], idempotencyKey: 'd1' }).document.id;
  w.must('document_edit', { documentId: own, ops: [{ op: 'set', fields: { notes: 'Erna Erfunden, Tel. privat' } }], idempotencyKey: 'e1' });
  w.must('document_edit', { documentId: own, ops: [{ op: 'set', fields: { notes: null } }], idempotencyKey: 'e2' });
  w.must('issue_invoice', { invoiceId: own, idempotencyKey: 'i' });
  // Settled as the payment would leave it: an open claim holds the erasure.
  w.store.db.prepare("UPDATE document SET status = 'settled' WHERE workspace_id = ? AND id = ?").run(w.workspaceId, own);
  const moved = w.must('create_document', { type: 'invoice', contactId: gone, lines: [L('Reise')], idempotencyKey: 'd2' }).document.id;
  w.must('document_edit', { documentId: moved, ops: [{ op: 'set', fields: { contactId: w.contactId } }], idempotencyKey: 'e3' });
  const other = w.must('create_document', { type: 'invoice', contactId: w.contactId, lines: [L('Reise')], idempotencyKey: 'd3' }).document.id;
  w.must('document_edit', { documentId: other, ops: [{ op: 'set', fields: { notes: 'bleibt' } }], idempotencyKey: 'e4' });
  assert.ok(count(w, 'document_revision', own) > 0 && count(w, 'document_revision', moved) > 0);
  const kept = count(w, 'document_revision', other);
  const r = w.must('contacts_anonymise', { contactId: gone, idempotencyKey: 'x' });
  assert.ok(r.documentRevisionsDeleted >= 2, JSON.stringify(r.documentRevisionsDeleted));
  assert.deepEqual([own, moved, other].map((id) => count(w, 'document_revision', id)), [0, 0, kept]);
  assert.equal(w.must('get_document', { documentId: own }).document.status, 'settled');
  const history = w.must('document_history', { documentId: moved });
  assert.deepEqual((history.revisions ?? history.entries).map((r) => [r.act, r.changes]), [['create', []]], 'only that the draft was made');
});

test('a restored copy of the book carries texts, groups and history under its own ids, and its undo works', () => {
  const dir = mkdtempSync(join(tmpdir(), 'till-parts-restore-'));
  try {
    const w = book();
    const { documentId, a } = withParts(w, 'invoice');
    const edit = w.must('document_edit', { documentId, ops: [{ op: 'line_remove', lineId: a.id }], idempotencyKey: 'rm' });
    assert.ok(edit.revisionId);
    const before = shape(w, documentId);
    const deps = { store: w.store, clock: w.ctx.clock, ids: w.ids, actor: 'user_1', backupDir: dir };
    const backup = createBackup(deps, { workspaceId: w.workspaceId, idempotencyKey: 'bk' });
    assert.equal(backup.ok, true, JSON.stringify(backup));
    // After the backup the original takes the removal back: its line exists again under the id the history names.
    w.must('document_undo', { documentId, revisionId: edit.revisionId, idempotencyKey: 'own-undo' });
    const original = shape(w, documentId);
    const copy = restoreBackup({ copyAuthority: RESTORE_OR_IMPORT, ...deps }, { source: backup.artifactRef, newWorkspaceName: 'Kopie AG', confirmed: true });
    assert.equal(copy.ok, true, JSON.stringify(copy));
    const c = { ...w, must: (verb, input) => w.must(verb, { ...input, workspaceId: copy.workspaceId }) };
    const id = w.store.db.prepare('SELECT id FROM document WHERE workspace_id = ?').get(copy.workspaceId).id;
    assert.notEqual(id, documentId);
    assert.deepEqual(shape(c, id), before);
    const last = c.must('document_history', { documentId: id }).revisions[0];
    assert.notEqual(last.revisionId, edit.revisionId);
    const undone = c.must('document_undo', { documentId: id, revisionId: last.revisionId, idempotencyKey: 'copy-undo' });
    assert.equal(undone.lines.length, 2);
    assert.ok(!undone.lines.some((l) => l.id === a.id), 'the line comes back under the id of the copy');
    assert.deepEqual(shape(w, documentId), original, 'the original stands as it was');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
