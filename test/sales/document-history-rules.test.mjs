// @ts-nocheck
/**
 * A10 US-A10.27, after the critic of 22.12.2026: the history of a draft loses no word, stays small, steps over a merged
 * customer and says what an undo could not give back. Synthetic data only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as turn } from 'node:timers/promises';

import { book, confirmedOrder } from './so-w0-support.mjs';
import { createBackup, restoreBackup, RESTORE_OR_IMPORT } from '../../dist/core/data/portability.js';
import { statesOf } from '../../dist/core/sales/documentRevisions.js';
import { getAction } from '../../dist/api/registry.js';

const lines = (n) => Array.from({ length: n }, (_, i) => ({ description: `Position ${i + 1}: Montage und Lieferung nach Angabe`, unitPriceMinor: 1000 + i, taxCode: 'UST81' }));

function draft(n = 1) {
  const w = book();
  const documentId = w.must('create_document', { type: 'invoice', contactId: w.contactId, lines: lines(n), idempotencyKey: 'd' }).document.id;
  let t = Date.parse('2026-07-16T08:00:00.000Z');
  w.ctx.clock = { now: () => new Date(t).toISOString() };
  const say = (notes, seconds = 5) => {
    t += seconds * 1000;
    return w.must('document_edit', { documentId, ops: [{ op: 'set', fields: { notes } }] });
  };
  const history = () => w.must('document_history', { documentId });
  const notes = () => history().revisions.filter((r) => r.act === 'edit').map((r) => [r.changes[0].before, r.changes[0].after]);
  const rows = () => w.store.db.prepare('SELECT * FROM document_revision WHERE document_id = ? ORDER BY seq').all(documentId);
  return { w, documentId, say, history, notes, rows, wait: (s) => (t += s * 1000) };
}

test('a step is what one person adds within a minute of its first change, never of its last', () => {
  const d = draft();
  let text = '';
  for (let i = 0; i < 9; i += 1) d.say((text += 'ab '), 15);
  // 15 s, 30 s … 135 s: the steps begin at 15, 90 (more than 60 s after 15).
  assert.deepEqual(d.notes().reverse(), [[null, 'ab '.repeat(5)], ['ab '.repeat(5), 'ab '.repeat(9)]]);
  assert.equal(d.rows()[1].at, '2026-07-16T08:00:15.000Z', 'the entry keeps the time it began');
});

test('a text that is shortened or replaced is a step of its own, and what stood there comes back', () => {
  const d = draft();
  d.say('Bitte');
  d.say('Bitte läuten');
  d.say('Bitte');
  d.say('Hof');
  assert.deepEqual(d.notes().reverse(), [[null, 'Bitte läuten'], ['Bitte läuten', 'Bitte'], ['Bitte', 'Hof']]);
  const undo = () => d.w.must('document_undo', { documentId: d.documentId, revisionId: d.history().undoable, idempotencyKey: d.w.key('u') }).document.notes;
  assert.deepEqual([undo(), undo(), undo()], ['Bitte', 'Bitte läuten', null]);
});

test('changes of an agent never fold, not into its own and not into a person\'s', () => {
  const d = draft();
  d.say('eins');
  for (const notes of ['eins zwei', 'eins zwei drei']) {
    d.w.ctx.actor = 'agent';
    assert.equal(getAction('document_edit').run({ ...d.w.ctx, origin: undefined }, { workspaceId: d.w.workspaceId, documentId: d.documentId, ops: [{ op: 'set', fields: { notes } }] }).ok, true);
  }
  assert.equal(d.rows().filter((r) => r.act === 'edit').length, 3);
});

test('two hundred edits of five hundred lines stay small, and every state reads back', async () => {
  const d = draft(500);
  d.w.must('settings_set', { key: 'documents.history_fold', value: 'off', idempotencyKey: 's' });
  const ids = d.w.must('get_document', { documentId: d.documentId }).lines.map((l) => l.id);
  const said = [];
  for (let i = 0; i < 200; i += 1) {
    d.wait(1);
    d.w.must('document_edit', { documentId: d.documentId, ops: [{ op: 'line_set', lineId: ids[i % 500], fields: { unitPriceMinor: 5000 + i } }] });
    said.push([ids[i % 500], 5000 + i]);
    // As between two calls of a real book: SQLite's memory for the statements of a call comes back only when the event loop
    // turns. Without it the 200 edits held 7 GB, and the file was killed beside other suites.
    await turn();
  }
  const rows = d.rows();
  const size = rows.reduce((n, r) => n + r.state_json.length, 0);
  const states = statesOf(rows);
  said.forEach(([id, price], i) => assert.equal(states[i + 1].lines.find((l) => l.id === id).unit_price_minor, price));
  assert.equal(states.every((s) => s.lines.length === 500), true);
  console.log(`# 200 edits of 500 lines: ${size} characters`);
  assert.ok(size < 3_000_000, `the stored states weigh ${size} characters`);
});

test('a restored copy of the book goes back to a state that is stored as a difference, order and removal included', () => {
  const dir = mkdtempSync(join(tmpdir(), 'till-history-restore-'));
  try {
    const d = draft(6);
    const { w, documentId } = d;
    const ids = w.must('get_document', { documentId }).lines.map((l) => l.id);
    const mid = w.must('document_edit', { documentId, ops: [{ op: 'line_remove', lineId: ids[1] }, { op: 'line_move', lineId: ids[5], after: null }] });
    w.must('document_edit', { documentId, ops: [{ op: 'line_remove', lineId: ids[0] }] });
    assert.ok(d.rows()[1].state_json.startsWith('{"diff":'), 'the state in the middle is a difference');
    const deps = { store: w.store, clock: w.ctx.clock, ids: w.ids, actor: 'user_1', backupDir: dir };
    const backup = createBackup(deps, { workspaceId: w.workspaceId, idempotencyKey: 'bk' });
    const copy = restoreBackup({ copyAuthority: RESTORE_OR_IMPORT, ...deps }, { source: backup.artifactRef, newWorkspaceName: 'Kopie AG', confirmed: true });
    assert.equal(copy.ok, true, JSON.stringify(copy));
    const own = (id, workspaceId) => {
      const h = w.must('document_history', { documentId: id, workspaceId }).revisions;
      const r = w.must('document_restore', { documentId: id, workspaceId, revisionId: h[h.length - 2].revisionId, idempotencyKey: 'back' });
      return r.lines.map((l) => l.description.split(':')[0]);
    };
    const want = ['Position 6', 'Position 1', 'Position 3', 'Position 4', 'Position 5'];
    const id = w.store.db.prepare('SELECT id FROM document WHERE workspace_id = ?').get(copy.workspaceId).id;
    assert.deepEqual(own(id, copy.workspaceId), want);
    assert.deepEqual(own(documentId, w.workspaceId), want);
    assert.ok(mid.revisionId);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('an undo steps over a merge of the customer, says so, and redo comes back', () => {
  const d = draft();
  const { w, documentId } = d;
  const survivor = w.must('create_contact', { name: 'Gärtnerei Lind', partyRole: 'customer', idempotencyKey: 'c' }).contact.id;
  w.must('document_edit', { documentId, ops: [{ op: 'set', fields: { title: 'Dach' } }] });
  w.must('contacts_merge', { sourceId: w.contactId, targetId: survivor, idempotencyKey: 'm' });
  assert.notEqual(d.history().undoable, null, 'nothing but the merge happened since');
  d.say('Hof');
  const merge = d.history().revisions.find((r) => r.act === 'outside');
  assert.equal(merge.stays, 'contact_merged');
  const undo = (revisionId = d.history().undoable) => w.run('document_undo', { documentId, revisionId, idempotencyKey: w.key('u') });
  assert.deepEqual(undo(merge.revisionId), { ok: false, error: 'nothing_to_undo', documentId, revisionId: merge.revisionId, reason: 'contact_merged' });
  assert.equal(undo().warnings, undefined);
  const back = undo();
  assert.deepEqual([back.document.title, back.document.contactId ?? back.document.contact_id], [null, survivor]);
  assert.deepEqual(back.warnings, [{ code: 'contact_merged', mergedId: w.contactId, contactId: survivor }]);
  assert.equal(d.history().undoable, null);
  assert.equal(undo(d.history().redoable).document.title, 'Dach');
  assert.equal(undo(d.history().redoable).document.notes, 'Hof');
});

test('taking back a lowered quantity whose rest another invoice bills warns, and the issue refuses', () => {
  const w = book();
  const orderId = confirmedOrder(w, [{ description: 'Montage', quantityMilli: 10000, unitPriceMinor: 12000, taxCode: 'UST81' }]);
  const bill = () => w.must('sales_order_invoice', { salesOrderId: orderId, idempotencyKey: w.key('i') }).invoiceId;
  const documentId = bill();
  const lineId = w.must('get_document', { documentId }).lines[0].id;
  const low = w.must('document_edit', { documentId, ops: [{ op: 'line_set', lineId, fields: { quantityMilli: 4000 } }] });
  bill();
  const back = w.must('document_undo', { documentId, revisionId: low.revisionId, idempotencyKey: 'u' });
  assert.equal(back.lines[0].quantityMilli, 10000);
  const soLineId = w.store.db.prepare('SELECT id FROM so_line WHERE sales_order_id = ?').get(orderId).id;
  assert.deepEqual(back.warnings.filter((x) => x.code === 'exceeds_order'), [{ code: 'exceeds_order', lines: [{ soLineId, allowedMilli: 10000, billedMilli: 16000 }], count: 1 }]);
  assert.equal(w.run('issue_invoice', { invoiceId: documentId, idempotencyKey: 'x' }).error, 'exceeds_order');
});

test('unit null puts a line back into the unit of its article, or is refused where the article names none', () => {
  const w = book();
  w.must('settings_set', { key: 'items.units', value: 'on', idempotencyKey: 's' });
  const item = (name, unit) => {
    const itemId = w.must('create_item', { name, ...(unit ? { unit } : {}), defaultUnitPriceMinor: 100, defaultTaxCode: 'UST81', idempotencyKey: w.key('it') }).item.id;
    return itemId;
  };
  const itemId = item('Mineral', 'piece');
  w.must('item_unit_set', { itemId, unit: 'box', num: 12, den: 1, idempotencyKey: 'u' });
  const made = w.must('create_document', { type: 'invoice', contactId: w.contactId, lines: [{ itemId, unit: 'box', quantityMilli: 2000, unitPriceMinor: 1100 }], idempotencyKey: 'd' });
  const edit = (unit) => w.run('document_edit', { documentId: made.document.id, ops: [{ op: 'line_set', lineId: made.lines[0].id, fields: { unit } }] });
  const unitOf = () => ({ ...w.store.db.prepare('SELECT unit, unit_num, unit_den FROM document_line WHERE id = ?').get(made.lines[0].id) });
  const r = edit(null);
  assert.deepEqual([unitOf(), r.warnings?.map((x) => [x.code, x.lines[0].fromUnit, x.lines[0].toUnit])], [{ unit: null, unit_num: null, unit_den: null }, [['price_kept', 'box', 'piece']]]);
  assert.notEqual(r.revisionId, null);
  assert.equal(edit(null).revisionId, null, 'it is in that unit already');
  w.must('document_edit', { documentId: made.document.id, ops: [{ op: 'line_set', lineId: made.lines[0].id, fields: { unit: 'box', unitNum: 12, unitDen: 1 } }] });
  w.store.db.prepare('UPDATE item SET unit = NULL WHERE id = ?').run(itemId);
  assert.deepEqual([edit(null).error, edit(null).field], ['invalid_input', 'fields.unit']);
});
