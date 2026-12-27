// @ts-nocheck
/**
 * A10 US-A10.26, US-A10.31 on a book FILE: two connections edit one draft (the Studio and an agent), and a book from
 * before the counter opens with its drafts at version 1 and its issued documents unchanged. Synthetic data only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import Database from 'better-sqlite3';

import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { fixedClock } from '../../dist/core/clock.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { getAction } from '../../dist/api/registry.js';
import { AT, book } from './so-w0-support.mjs';

const LINES = [
  { description: 'Montage', unitPriceMinor: 10000, taxCode: 'UST81' },
  { description: 'Reise', unitPriceMinor: 5000, taxCode: 'UST81' },
];

function onFile(run) {
  const dir = mkdtempSync(join(tmpdir(), 'till-draft-version-'));
  try {
    run(join(dir, 'till.db'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('two connections on one draft: both changes stay, the version counts both, an issue decided before the other write is refused', () => {
  onFile((location) => {
    const clock = fixedClock(AT);
    const store = new SqliteStore({ location, clock });
    const w = book({ store });
    const d = w.must('create_document', { type: 'invoice', contactId: w.contactId, lines: LINES, idempotencyKey: 'd' });
    const documentId = d.document.id;
    const [a, b] = d.lines;
    const second = new SqliteStore({ location, clock });
    const agent = (verb, input) => getAction(verb).run({ store: second, clock, ids: { next: (p) => `${p}_agent_${w.ids.next('n')}` }, actor: 'agent_1' }, { workspaceId: w.workspaceId, ...input });
    w.must('document_edit', { documentId, ops: [{ op: 'line_set', lineId: a.id, fields: { quantityMilli: 2000 } }], idempotencyKey: 's1' });
    const r = agent('document_edit', { documentId, ops: [{ op: 'line_set', lineId: b.id, fields: { description: 'Anfahrt' } }], idempotencyKey: 'a1' });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.document.draftVersion, 3);
    assert.deepEqual(r.lines.map((l) => [l.id, l.description, l.quantityMilli]), [[a.id, 'Montage', 2000], [b.id, 'Anfahrt', 1000]]);
    const late = w.run('issue_invoice', { invoiceId: documentId, expectVersion: 2, idempotencyKey: 'i' });
    assert.deepEqual([late.error, late.draftVersion], ['draft_changed', 3]);
    assert.deepEqual(w.must('document_history', { documentId }).revisions.map((x) => x.actor), ['agent_1', 'user_1', 'user_1']);
    second.close();
    store.close();
  });
});

test('a book from before the counter: every document opens at 1, an issued one keeps every other cell', () => {
  onFile((location) => {
    const w = book({ store: new SqliteStore({ location, clock: fixedClock(AT) }), ids: sequenceIdGen() });
    const draft = w.must('create_document', { type: 'invoice', contactId: w.contactId, lines: LINES, idempotencyKey: 'd' }).document.id;
    const issued = w.must('create_document', { type: 'invoice', contactId: w.contactId, lines: LINES, idempotencyKey: 'e' }).document.id;
    w.must('issue_invoice', { invoiceId: issued, idempotencyKey: 'i' });
    w.store.close();
    const old = new Database(location);
    old.exec('ALTER TABLE document DROP COLUMN draft_version');
    const before = old.prepare('SELECT * FROM document WHERE id = ?').get(issued);
    old.close();
    const store = new SqliteStore({ location, clock: fixedClock(AT) });
    const { draft_version: v, ...after } = store.db.prepare('SELECT * FROM document WHERE id = ?').get(issued);
    assert.equal(v, 1);
    assert.deepEqual(after, before);
    const read = getAction('get_document').run({ store, clock: fixedClock(AT), ids: w.ids, actor: 'user_1' }, { workspaceId: w.workspaceId, documentId: draft });
    assert.equal(read.document.draftVersion, 1);
    store.close();
  });
});
