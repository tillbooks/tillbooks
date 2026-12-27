// @ts-check
/**
 * §H-TENANT on the lines of a sales document (26.12.2026). A line is read, counted and deleted by its document AND its
 * workspace. A line belongs to one document and a document to one workspace, so no verb leads to another workspace's
 * line; the probe plants one by hand, the way a damaged or foreign file could hold it, and shows that it is never read
 * into this workspace's invoice, its count or its deletion.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { createWorkspace } from '../../dist/core/setup/index.js';
import { createDocument, transitionDocument, getDocument } from '../../dist/core/sales/index.js';
import { setup, legsOf, GROSS_MINOR } from '../payments/support.mjs';

/** A second workspace in the same file, and a copy of `lineId` that names that workspace on THIS workspace's document. */
function plantForeignLine(t, lineId) {
  const other = createWorkspace(t.deps, { name: 'Malerei Seeblick GmbH' }).workspaceId;
  const row = t.store.db.prepare('SELECT * FROM document_line WHERE id = ?').get(lineId);
  const copy = { ...row, id: `${lineId}-fremd`, workspace_id: other, position: 99 };
  const cols = Object.keys(copy);
  t.store.db.prepare(`INSERT INTO document_line (${cols.join(', ')}) VALUES (${cols.map((c) => `@${c}`).join(', ')})`).run(copy);
  return other;
}

function draft(t, key) {
  const created = /** @type {any} */ (createDocument(t.ctx, {
    type: 'invoice',
    contactId: t.customerId,
    lines: [{ description: 'Beratung', unitPriceMinor: 100000, taxCode: 'UST81' }],
    idempotencyKey: key,
  }));
  assert.ok(created.ok, JSON.stringify(created));
  const line = t.store.db.prepare('SELECT id FROM document_line WHERE workspace_id = ? AND document_id = ?').get(t.workspaceId, /** @type {any} */ (created).document.id);
  return { id: /** @type {any} */ (created).document.id, lineId: line.id };
}

test('an invoice is issued, posted and shown from its own workspace\'s lines alone', () => {
  const t = setup();
  const doc = draft(t, 'd1');
  plantForeignLine(t, doc.lineId);
  const issued = /** @type {any} */ (transitionDocument(t.ctx, { documentId: doc.id, to: 'issued', idempotencyKey: 'i1' }));
  assert.ok(issued.ok, JSON.stringify(issued));
  assert.equal(issued.document.totalMinor, GROSS_MINOR);
  const shown = /** @type {any} */ (getDocument(t.ctx, { documentId: doc.id }));
  assert.equal((shown.lines ?? shown.document.lines).length, 1, 'the planted line is not shown');
  const legs = legsOf(t.store, t.workspaceId, issued.document.postedEntryId);
  assert.equal(legs.find((l) => l.number === '1100')?.debit, GROSS_MINOR, 'the receivable is the one line');
  assert.equal(legs.filter((l) => l.number === '2200').reduce((n, l) => n + (l.credit ?? 0), 0), 8100);
});

test('a draft whose only line names another workspace has no line: it is not issued, and deleting the draft does not delete a foreign row', () => {
  const t = setup();
  const doc = draft(t, 'd2');
  const other = createWorkspace(t.deps, { name: 'Malerei Seeblick GmbH' }).workspaceId;
  // The count that lets a document issue: the draft's one line is made another workspace's.
  t.store.db.prepare('UPDATE document_line SET workspace_id = ? WHERE id = ?').run(other, doc.lineId);
  const issued = transitionDocument(t.ctx, { documentId: doc.id, to: 'issued', idempotencyKey: 'i2' });
  assert.equal(issued.ok, false);
  assert.equal(issued.error, 'needs_lines');
  // Deleting the draft takes this workspace's lines only. The planted row still names the document, so the store itself
  // refuses to delete the document under it: the act fails whole, and nothing of the other workspace is touched.
  assert.throws(() => transitionDocument(t.ctx, { documentId: doc.id, to: 'cancelled', idempotencyKey: 'c2' }), /FOREIGN KEY/);
  assert.equal(/** @type {any} */ (t.store.db.prepare('SELECT status FROM document WHERE id = ?').get(doc.id)).status, 'draft');
  assert.equal(/** @type {any} */ (t.store.db.prepare('SELECT COUNT(*) AS n FROM document_line WHERE workspace_id = ?').get(other)).n, 1, 'the other workspace\'s row is not deleted from here');
});
