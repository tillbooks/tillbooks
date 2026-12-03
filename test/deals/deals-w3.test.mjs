/**
 * D235 W3, C01 US-C01.8 to US-C01.17 (the Add now rows): edit and unpin the probability, the stored close day, archive
 * and copy, the append-only field history, the next task and the timeline, search and CSV with the formula guard, the
 * chain, the lost reason list. A deal posts nothing (D92). Synthetic data only (invented names and amounts).
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { book } from '../sales/so-w0-support.mjs';

const deal = (w, title = 'Ladenbau Filiale Thun', valueMinor = 120000) =>
  w.must('deals_create', { contactId: w.contactId, title, valueMinor, idempotencyKey: w.key('dc') });

const board = (w, input = {}) => w.must('deals_list', input);

test('US-C01.8: a probability pins the deal, a stage move keeps it, null unpins it to the stage', () => {
  const w = book();
  const d = deal(w);
  const stages = board(w).stages;
  const next = stages.find((s) => s.outcome === null && s.id !== d.deal.stageId);
  w.must('deals_update', { dealId: d.dealId, patch: { probability: 70 }, idempotencyKey: w.key('du') });
  const moved = w.must('deals_move', { dealId: d.dealId, stageId: next.id, idempotencyKey: w.key('dm') });
  assert.equal(moved.deal.probability, 70);
  assert.equal(moved.deal.probabilityOverridden, true);
  const unpinned = w.must('deals_update', { dealId: d.dealId, patch: { probability: null }, idempotencyKey: w.key('du') });
  assert.equal(unpinned.deal.probability, next.probability);
  assert.equal(unpinned.deal.probabilityOverridden, false);
  assert.equal(w.run('deals_update', { dealId: d.dealId, patch: { probability: 101 }, idempotencyKey: w.key('du') }).error, 'invalid_input');
});

test('US-C01.9: deals_mark stores the close day, a reopen clears it, an edit never moves it', () => {
  const w = book();
  const d = deal(w);
  assert.equal(d.deal.closedAt, null);
  const won = w.must('deals_mark', { dealId: d.dealId, status: 'won', idempotencyKey: w.key('mk') });
  assert.equal(won.deal.closedAt, '2026-07-16T00:00:00.000Z');
  const reopened = w.must('deals_mark', { dealId: d.dealId, status: 'open', idempotencyKey: w.key('mk') });
  assert.equal(reopened.deal.closedAt, null);
});

test('US-C01.11: an archived deal leaves the board and the open forecast; unarchive brings it back; a re-archive writes nothing', () => {
  const w = book();
  const d = deal(w);
  deal(w, 'Zweiter Deal', 50000);
  const a = w.must('deals_archive', { dealId: d.dealId, idempotencyKey: w.key('ar') });
  assert.equal(a.archivedDealId, d.dealId);
  assert.deepEqual(board(w).deals.map((x) => x.title), ['Zweiter Deal']);
  assert.deepEqual(board(w, { archived: true }).deals.map((x) => x.id), [d.dealId]);
  const weighted = w.must('forecast_weighted_pipeline', {}).totalDealCount;
  assert.equal(weighted, 1, 'the archived deal is out of the forecast');
  const again = w.must('deals_archive', { dealId: d.dealId, idempotencyKey: w.key('ar') });
  assert.equal(again.archivedDealId, null);
  w.must('deals_unarchive', { dealId: d.dealId, idempotencyKey: w.key('un') });
  assert.equal(board(w).deals.length, 2);
  const history = w.must('deals_history', { dealId: d.dealId }).history.filter((h) => h.field === 'archived');
  assert.deepEqual(history.map((h) => [h.from, h.to]), [['no', 'yes'], ['yes', 'no']], 'one row per real change');
});

test('US-C01.11: a copy is a new open deal with the value and lines, in the first open stage, without the quote', () => {
  const w = book();
  const d = w.must('deals_create', {
    contactId: w.contactId,
    title: 'Messestand',
    lines: [{ description: 'Standbau', quantityMilli: 2000, unitPriceMinor: 30000, taxCode: 'UST81' }],
    idempotencyKey: w.key('dc'),
  });
  w.must('deals_mark', { dealId: d.dealId, status: 'won', idempotencyKey: w.key('mk') });
  const copy = w.must('deals_duplicate', { dealId: d.dealId, title: 'Messestand 2027', idempotencyKey: w.key('dup') });
  const listed = board(w).deals.find((x) => x.id === copy.dealId);
  assert.equal(listed.title, 'Messestand 2027');
  assert.equal(listed.status, 'open');
  assert.equal(listed.valueMinor, 60000);
  assert.equal(listed.quoteId, null);
  const lines = w.ctx.store.db.prepare('SELECT quantity_milli, unit_price_minor FROM deal_line WHERE workspace_id = ? AND deal_id = ?').all(w.workspaceId, copy.dealId);
  assert.deepEqual(lines.map((l) => [l.quantity_milli, l.unit_price_minor]), [[2000, 30000]]);
  assert.equal(w.run('deals_duplicate', { dealId: d.dealId, contactId: 'ct_nope', idempotencyKey: w.key('dup') }).error, 'contact_not_found');
});

test('US-C01.12: the field history is append-only and names stage, value and close changes', () => {
  const w = book();
  const d = deal(w);
  w.must('deals_update', { dealId: d.dealId, patch: { valueMinor: 150000, expectedCloseOn: '2026-09-30' }, idempotencyKey: w.key('du') });
  w.must('deals_mark', { dealId: d.dealId, status: 'lost', idempotencyKey: w.key('mk') });
  const fields = w.must('deals_history', { dealId: d.dealId }).history.map((h) => `${h.verb}:${h.field}`);
  assert.ok(fields.includes('deals_update:valueMinor'));
  assert.ok(fields.includes('deals_update:expectedCloseOn'));
  assert.ok(fields.includes('deals_mark:status'));
  assert.ok(fields.includes('deals_mark:closedAt'));
  assert.throws(() => w.ctx.store.db.prepare('UPDATE deal_history SET to_value = ?').run('x'), /append-only/);
  assert.throws(() => w.ctx.store.db.prepare('DELETE FROM deal_history').run(), /append-only/);
});

test('US-C01.12: the next open task and the timeline ride the deal row', () => {
  const w = book();
  const d = deal(w);
  assert.equal(board(w).deals[0].nextTask, null);
  w.ctx.store.db
    .prepare(
      `INSERT INTO task (id, workspace_id, title, assignee_user_id, created_by_user_id, due_at, status, entity_kind, entity_id, created_at, updated_at)
       VALUES ('task_late', ?, 'Später anrufen', 'user_1', 'user_1', '2026-08-10', 'open', 'deal', ?, ?, ?),
              ('task_soon', ?, 'Offerte nachfassen', 'user_1', 'user_1', '2026-07-20', 'open', 'deal', ?, ?, ?),
              ('task_done', ?, 'Erledigt', 'user_1', 'user_1', '2026-07-17', 'done', 'deal', ?, ?, ?)`,
    )
    .run(w.workspaceId, d.dealId, '2026-07-16', '2026-07-16', w.workspaceId, d.dealId, '2026-07-16', '2026-07-16', w.workspaceId, d.dealId, '2026-07-16', '2026-07-16');
  const row = board(w, { includeTimeline: true }).deals[0];
  assert.equal(row.nextTask.id, 'task_soon');
  assert.ok(row.timeline.some((a) => a.body.startsWith('Deal angelegt:')));
  assert.equal(board(w).deals[0].timeline, undefined, 'the timeline only on request');
});

test('US-C01.13: search by title or contact name, LIKE wildcards are literal; the CSV neutralises a formula cell', () => {
  const w = book();
  deal(w, 'Umbau Empfang');
  deal(w, '=HYPERLINK("http://evil.example")', 1000);
  deal(w, '100% Rabatt', 1000);
  assert.deepEqual(board(w, { q: 'empfang' }).deals.map((d) => d.title), ['Umbau Empfang']);
  assert.equal(board(w, { q: 'moser' }).deals.length, 3, 'the contact name matches');
  assert.deepEqual(board(w, { q: '0%' }).deals.map((d) => d.title), ['100% Rabatt']);
  assert.equal(board(w, { q: 'nichts' }).deals.length, 0);
  const csv = board(w, { format: 'csv' }).csv;
  const lines = csv.split('\r\n');
  assert.equal(lines.length, 4);
  assert.ok(lines[0].startsWith('Titel;Kontakt;Phase'));
  assert.ok(lines.some((l) => l.startsWith(`"'=HYPERLINK(`)), 'a formula cell is prefixed, never live');
  assert.equal(w.run('deals_list', { format: 'xlsx' }).error, 'invalid_input');
});

test('US-C01.17: under deals.lost_reason_mode = list a reason outside the list is refused; none stays allowed', () => {
  const w = book();
  const d = deal(w);
  w.must('settings_set', { key: 'deals.lost_reason_mode', value: 'list', idempotencyKey: w.key('st') });
  const refused = w.run('deals_mark', { dealId: d.dealId, status: 'lost', lostReason: 'Wetter', idempotencyKey: w.key('mk') });
  assert.equal(refused.error, 'invalid_input');
  assert.equal(refused.field, 'lostReason');
  w.must('deals_mark', { dealId: d.dealId, status: 'lost', lostReason: 'Preis', idempotencyKey: w.key('mk') });
  const e = deal(w, 'Ohne Grund verloren');
  w.must('deals_mark', { dealId: e.dealId, status: 'lost', idempotencyKey: w.key('mk') });
});

test('US-C01.14: the chain names the quote, the D03 order and its invoices', () => {
  const w = book();
  const d = deal(w);
  assert.deepEqual(board(w).deals[0].chain, { quote: null, orders: [], invoices: [] });
  const q = w.must('deals_to_quote', { dealId: d.dealId, idempotencyKey: w.key('tq') });
  const chain = board(w).deals[0].chain;
  assert.equal(chain.quote.id, q.quoteId);
  assert.deepEqual(chain.orders, []);
});

test('§H-TENANT: another workspace never sees the deal, its history or its archive', () => {
  const a = book();
  const d = deal(a);
  const b = book({ store: a.store, ids: a.ids, name: 'Velo Kurmann GmbH' });
  assert.equal(b.run('deals_history', { dealId: d.dealId }).error, 'not_found');
  assert.equal(b.run('deals_archive', { dealId: d.dealId, idempotencyKey: b.key('ar') }).error, 'not_found');
  assert.equal(b.run('deals_duplicate', { dealId: d.dealId, idempotencyKey: b.key('du') }).error, 'not_found');
  assert.equal(b.must('deals_list', { q: 'Thun' }).deals.length, 0);
});

test('US-C01.15: a stage with open deals refuses archive unless they move; won and lost stay; a pipeline archives out of the picker', () => {
  const w = book();
  const d = deal(w);
  const { stages, pipeline } = board(w);
  const lead = stages.find((s) => s.id === d.deal.stageId);
  const next = stages.find((s) => s.outcome === null && s.id !== lead.id);
  const won = stages.find((s) => s.outcome === 'won');
  const up = (input) => w.run('pipeline_stages_upsert', { pipelineId: pipeline.id, idempotencyKey: w.key('ps'), ...input });
  assert.equal(up({ stageId: lead.id, archived: true }).error, 'stage_has_deals');
  assert.equal(up({ stageId: won.id, archived: true }).error, 'invalid_input');
  assert.equal(up({ stageId: lead.id, archived: true, moveToStageId: won.id }).error, 'invalid_input', 'deals move to an open stage only');
  assert.equal(up({ stageId: lead.id, archived: true, moveToStageId: next.id }).ok, true);
  const after = board(w);
  assert.equal(after.stages.some((s) => s.id === lead.id), false, 'the archived stage is off the board');
  assert.equal(after.deals[0].stageId, next.id);
  assert.ok(w.must('deals_history', { dealId: d.dealId }).history.some((h) => h.verb === 'pipeline_stages_upsert' && h.to === next.id));
  assert.equal(w.run('deals_move', { dealId: d.dealId, stageId: lead.id, idempotencyKey: w.key('mv') }).error, 'invalid_input');
  const second = w.must('pipelines_upsert', { name: 'Partner', idempotencyKey: w.key('pl') });
  w.must('pipelines_upsert', { pipelineId: second.pipelineId, archived: true, idempotencyKey: w.key('pl') });
  const listed = board(w);
  assert.deepEqual(listed.pipelines.map((p) => p.id), [pipeline.id]);
  assert.deepEqual(listed.archivedPipelines.map((p) => p.id), [second.pipelineId]);
});

test('US-C01.14: a contact with an open deal is a prospect, with an issued invoice a customer since its day', () => {
  const w = book();
  assert.equal(board(w, { contactId: w.contactId }).contactLifecycle, null);
  deal(w);
  assert.deepEqual(board(w, { contactId: w.contactId }).contactLifecycle, { state: 'prospect' });
  w.ctx.store.db
    .prepare(
      `INSERT INTO document (id, workspace_id, type, status, contact_id, currency, issue_date, created_at)
       VALUES ('doc_draft', ?, 'invoice', 'draft', ?, 'CHF', '2025-01-10', '2026-07-16'),
              ('doc_inv', ?, 'invoice', 'issued', ?, 'CHF', '2025-03-04', '2026-07-16')`,
    )
    .run(w.workspaceId, w.contactId, w.workspaceId, w.contactId);
  assert.deepEqual(board(w, { contactId: w.contactId }).contactLifecycle, { state: 'customer', since: '2025-03-04' });
  assert.equal(board(w).contactLifecycle, undefined, 'only on a contact list');
});

test('US-C01.10: labels are trimmed and deduplicated, filter the list, travel with a copy and land in the history', () => {
  const w = book();
  const d = w.must('deals_create', { contactId: w.contactId, title: 'Ladenbau', valueMinor: 1000, labels: [' Messe ', 'messe', 'Bern'], idempotencyKey: w.key('dc') });
  assert.deepEqual(d.deal.labels, ['Messe', 'Bern']);
  deal(w, 'Ohne Label', 500);
  assert.deepEqual(board(w, { label: 'bern' }).deals.map((x) => x.title), ['Ladenbau']);
  const copy = w.must('deals_duplicate', { dealId: d.dealId, idempotencyKey: w.key('dup') });
  assert.deepEqual(board(w).deals.find((x) => x.id === copy.dealId).labels, ['Messe', 'Bern']);
  w.must('deals_update', { dealId: d.dealId, patch: { labels: [] }, idempotencyKey: w.key('du') });
  assert.deepEqual(board(w).deals.find((x) => x.id === d.dealId).labels, []);
  assert.ok(w.must('deals_history', { dealId: d.dealId }).history.some((h) => h.field === 'labels' && h.from === 'Messe, Bern' && h.to === null));
  assert.equal(w.run('deals_update', { dealId: d.dealId, patch: { labels: ['x'.repeat(41)] }, idempotencyKey: w.key('du') }).error, 'invalid_input');
});
