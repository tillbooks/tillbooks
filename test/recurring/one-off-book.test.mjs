// @ts-nocheck
/**
 * A12 US-A12.10, the one-off lines of a Serie around the acts of the whole book: a backup and its restore, a merge of the
 * customer, the upgrade that gives stored lines their ids, and the queue that asks about an open line. Synthetic book.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import Database from 'better-sqlite3';

import { call, world, serie, tick, settled, runs, scheduleRow, on } from './w2-support.mjs';
import { dialCapabilitiesForCall } from '../../dist/core/agent/index.js';
import { wiredContext } from '../../dist/api/registry.js';
import { createBackup, restoreBackup, RESTORE_OR_IMPORT } from '../../dist/core/data/portability.js';
import { recurringAttentionProvider } from '../../dist/core/recurring/attentionProvider.js';
import { DATA_MIGRATIONS } from '../../dist/core/store/migrations.js';

const L = (description) => ({ description, unitPriceMinor: 5000, taxCode: 'UST81' });
let n = 0;
const key = () => `ob${++n}`;
const must = (w, name, input) => {
  const res = call(w.deps, name, { workspaceId: w.workspaceId, ...input });
  assert.equal(res.ok, true, `${name}: ${JSON.stringify(res)}`);
  return res;
};
const save = (w, s, input) => must(w, 'update_recurring_schedule', { scheduleId: s.id, patch: {}, ...input });
const words = (lines) => lines.map((l) => l.description);
const invoicesWith = (w, word) => w.deps.store.db.prepare('SELECT COUNT(DISTINCT document_id) FROM document_line WHERE workspace_id = ? AND description = ?').pluck().get(w.workspaceId, word);

test('a restored book: the line stays bound to the restored draft, is billed once, and its record names the restored documents', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'till-ob-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const w = world('restore');
  const s = serie(w, { autoIssue: true });
  save(w, s, { nextOnly: [L('EINS')] });
  must(w, 'close_month', { period: '2026-07', idempotencyKey: key() });
  const first = tick(w, '2026-07-16').results[0];
  save(w, s, { nextOnly: [L('ZWEI')] });
  // One line left the list outside a run: its record in the audit chain names the Serie, the line and the document.
  const weekly = serie(w, { interval: 'monthly', autoIssue: true });
  save(w, weekly, { nextOnly: [L('DREI')] });
  const moved = tick(w, '2026-07-16', { scheduleIds: [weekly.id] }).results[0].documentId;
  must({ ...w, deps: on(w, '2026-07-16') }, 'update_recurring_schedule', { scheduleId: weekly.id, patch: { interval: 'weekly', anchorDate: '2026-12-07' } });
  must(w, 'reopen_month', { period: '2026-07', idempotencyKey: key() });
  must({ ...w, deps: on(w, '2026-07-17') }, 'issue_invoice', { invoiceId: moved, idempotencyKey: key() });
  save(w, weekly, {});

  const deps = { ...w.deps, actor: 'user_1', backupDir: join(dir, 'b'), copyAuthority: RESTORE_OR_IMPORT };
  const backup = createBackup(deps, { workspaceId: w.workspaceId, idempotencyKey: key() });
  assert.equal(backup.ok, true, JSON.stringify(backup));
  const back = restoreBackup(deps, { source: backup.artifactRef, newWorkspaceName: 'Kopie Feldmann GmbH', confirmed: true, agentPowers: 'as_backup' });
  assert.equal(back.ok, true, JSON.stringify(back));
  const r = { ...w, workspaceId: back.workspaceId };
  const rs = must(r, 'list_recurring_schedules', {}).schedules.find((x) => x.nextOnlyInDraft.length > 0);
  const [draft] = rs.nextOnlyInDraft;
  assert.notEqual(draft.documentId, first.documentId);
  assert.deepEqual([words(draft.lines), words(rs.nextOnly)], [['EINS'], ['ZWEI']]);
  assert.equal(must(r, 'get_document', { documentId: draft.documentId }).document.status, 'draft');
  assert.equal(JSON.parse(scheduleRow(r, rs.id).one_off_draft).documentId, draft.documentId);
  assert.deepEqual(JSON.parse(runs(r, rs.id)[0].note).nextOnlyIds, draft.lines.map((l) => l.id));
  const [serieId, , documentId] = w.deps.store.db.prepare("SELECT entity_id FROM audit_log WHERE workspace_id = ? AND entity_kind = 'recurring_one_off'").pluck().get(r.workspaceId).split(':');
  assert.equal(scheduleRow(r, serieId).interval, 'weekly');
  assert.equal(must(r, 'get_document', { documentId }).document.status !== 'draft', true);

  // The memo of its keys is not in a backup, but what its draft covers is: July is not drafted once more. The run leaves the
  // restored draft to a person, and August waits for it.
  const [waits] = tick(r, '2026-08-16', { scheduleIds: [rs.id] }).results;
  assert.deepEqual([waits.outcome, waits.error, waits.documentId], ['failed', 'draft_diverged', draft.documentId]);
  assert.deepEqual([invoicesWith(r, 'EINS'), invoicesWith(r, 'ZWEI')], [1, 0]);
  must({ ...r, deps: on(r, '2026-08-17') }, 'issue_invoice', { invoiceId: draft.documentId, idempotencyKey: key() });
  tick(r, '2026-09-16', { scheduleIds: [rs.id] });
  assert.deepEqual([invoicesWith(r, 'EINS'), invoicesWith(r, 'ZWEI'), scheduleRow(r, rs.id).next_only], [1, 1, null]);
  assert.deepEqual(words(must(w, 'get_recurring_schedule', { scheduleId: s.id }).schedule.nextOnlyInDraft[0].lines), ['EINS'], 'the source is as it was');
});

test('a merged customer: each line keeps its id and its place, free, on a draft or open', () => {
  const w = world('merge');
  const s = serie(w, {});
  save(w, s, { nextOnly: [L('EINS')] });
  tick(w, '2026-07-16');
  save(w, s, { nextOnly: [L('ZWEI')] });
  const { db } = w.deps.store;
  const listed = JSON.parse(scheduleRow(w, s.id).next_only);
  const { documentId } = listed[0].draft;
  db.prepare('UPDATE recurring_schedule SET next_only = ? WHERE id = ?').run(JSON.stringify([...listed, { ...L('DREI'), id: 'rtline_900', open: { reason: 'older_draft', documentId, currency: 'CHF' } }]), s.id);
  const before = scheduleRow(w, s.id);
  const targetId = must(w, 'create_contact', { partyRole: 'customer', name: 'Gärtnerei Lindenhof AG', idempotencyKey: key() }).contact.id;
  must(w, 'contacts_merge', { sourceId: before.contact_id, targetId, idempotencyKey: key() });
  const after = scheduleRow(w, s.id);
  assert.deepEqual([after.contact_id, after.next_only, after.one_off_draft], [targetId, before.next_only, before.one_off_draft]);
  tick(w, '2026-08-16');
  assert.deepEqual(['EINS', 'ZWEI', 'DREI'].map((word) => invoicesWith(w, word)), [1, 1, 0]);
});

test('the upgrade gives every stored one-off line an id, changes nothing else and writes no history', () => {
  const db = new Database(':memory:');
  db.exec('CREATE TABLE recurring_schedule (id TEXT, next_only TEXT); CREATE TABLE audit_log (id TEXT)');
  const put = db.prepare('INSERT INTO recurring_schedule VALUES (?, ?)');
  put.run('a', JSON.stringify([L('EINS'), { ...L('ZWEI'), id: 'rtline_7' }, L('EINS')]));
  put.run('b', null);
  put.run('c', 'kaputt');
  put.run('d', JSON.stringify([{ ...L('ZWEI'), id: 'rtline_8' }]));
  const step = DATA_MIGRATIONS.find((m) => m.name.startsWith('a12-one-off-line-ids'));
  const read = () => db.prepare('SELECT next_only FROM recurring_schedule ORDER BY id').pluck().all();
  const was = read();
  step.apply(db);
  const once = read();
  const [first, second, third] = JSON.parse(once[0]);
  assert.match(first.id, /^rtline_/);
  assert.notEqual(first.id, third.id);
  assert.deepEqual([second.id, once.slice(1)], ['rtline_7', was.slice(1)]);
  assert.deepEqual(JSON.parse(once[0]).map(({ id: _id, ...l }) => l), [L('EINS'), L('ZWEI'), L('EINS')]);
  step.apply(db);
  assert.deepEqual(read(), once, 'run again, it changes nothing');
  assert.equal(db.prepare('SELECT COUNT(*) FROM audit_log').pluck().get(), 0);
});

test('an open line asks in the Serien queue, on a paused Serie too, and leaves with the answer; no other workspace sees it', () => {
  const w = world('ask');
  const s = serie(w, { name: 'Pflege Lindenhof' });
  const { documentId } = tick(w, '2026-07-16').results[0];
  const queue = (workspaceId) => {
    const ctx = wiredContext(w.deps, workspaceId);
    const items = recurringAttentionProvider.list(ctx, { limit: 20 });
    assert.equal(recurringAttentionProvider.count(ctx), items.length);
    return items.map((i) => [i.titleKey, i.titleParams, i.reasonCode, i.deepLink.params.schedule]);
  };
  const open = { reason: 'older_draft', documentId, currency: 'CHF' };
  w.deps.store.db.prepare('UPDATE recurring_schedule SET next_only = ? WHERE id = ?').run(JSON.stringify([{ ...L('EINS'), id: 'rtline_900', open }, { ...L('ZWEI'), id: 'rtline_901', open }]), s.id);
  const asked = [['attention.item.recurringOneOffOpen.title', { serie: 'Pflege Lindenhof', count: 2 }, 'one_off_open', s.id]];
  assert.deepEqual(queue(w.workspaceId), asked);
  must(w, 'pause_recurring_schedule', { scheduleId: s.id });
  assert.deepEqual(queue(w.workspaceId), asked);
  save(w, s, { oneOffOpen: [{ id: 'rtline_900', billed: true }, { id: 'rtline_901', billed: false }] });
  assert.deepEqual(queue(w.workspaceId), []);
  assert.deepEqual(words(must(w, 'get_recurring_schedule', { scheduleId: s.id }).schedule.nextOnly), ['ZWEI']);
  assert.equal(settled(w, s.id).length, 1);
});

test('an answer about an open line decides what a run bills, so an agent drafts it for a person', () => {
  const call = { workspaceId: 'ws_1', scheduleId: 'rsched_1', patch: {} };
  assert.deepEqual(dialCapabilitiesForCall('update_recurring_schedule', { ...call, oneOffOpen: [{ id: 'rtline_1', billed: true }] }), ['issue']);
  assert.deepEqual(dialCapabilitiesForCall('update_recurring_schedule', call), []);
});
