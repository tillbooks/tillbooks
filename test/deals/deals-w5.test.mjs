/**
 * D235 W5, C01 §2b and C03 §2b, the Add now off rows: each behind a setting or a record field whose default keeps
 * today's behaviour (D172). Owner, persons and source; delete; weighted and idle; the lead inbox and the move across
 * pipelines; the required lost reason; merge; own activity types; the forecast's date field and the unweighted
 * pipeline. A deal posts nothing (D92). Synthetic data only (invented names and amounts).
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { book } from '../sales/so-w0-support.mjs';
import { fixtureDb } from '../support/access-fixture.mjs';

const deal = (w, title = 'Ladenbau Filiale Thun', valueMinor = 120000, extra = {}) =>
  w.must('deals_create', { contactId: w.contactId, title, valueMinor, idempotencyKey: w.key('dc'), ...extra });

const board = (w, input = {}) => w.must('deals_list', input);
const set = (w, key, value) => w.must('settings_set', { key, value, idempotencyKey: w.key('set') });

/** An accepted member of the workspace (the owner a deal may name). The first member also seats the actor as owner. */
function member(w, userId, actorId = null, role = 'member') {
  if (actorId === null && w.store.db.prepare('SELECT COUNT(*) AS n FROM workspace_member WHERE workspace_id = ?').get(w.workspaceId).n === 0) member(w, 'usr_owner', 'user_1', 'owner');
  fixtureDb(w.store).prepare('INSERT INTO user (id, actor_id, email, created_at) VALUES (?, ?, ?, ?)').run(userId, actorId, `${userId}@feldmann.example`, '2026-01-01');
  fixtureDb(w.store)
    .prepare(`INSERT INTO workspace_member (id, workspace_id, user_id, role, invited_at, accepted_at, created_by) VALUES (?, ?, ?, ?, ?, ?, 'user_1')`)
    .run(`wm_${userId}`, w.workspaceId, userId, role, '2026-01-01', '2026-01-01');
}

/** A person of the deal's company (C00 company_contact_id). */
function person(w, id, companyId = w.contactId) {
  w.store.db
    .prepare(`INSERT INTO contact (id, workspace_id, party_role, name, default_currency, payment_terms_days, created_at, company_contact_id) VALUES (?, ?, 'customer', ?, 'CHF', 30, ?, ?)`)
    .run(id, w.workspaceId, `Person ${id}`, '2026-01-01', companyId);
}

test('defaults keep today: every W5 option is off, no inbox, the activity types are the five kinds', () => {
  const w = book();
  deal(w);
  const b = board(w);
  assert.deepEqual(b.options, { moreFields: false, allowDelete: false, allowMerge: false, leads: false });
  assert.equal(b.lostReasonRequired, false);
  assert.deepEqual(b.activityTypes.map((t) => t.kind), ['note', 'call', 'email', 'meeting', 'task']);
  assert.deepEqual(b.sources, ['Website', 'Empfehlung', 'Messe', 'Bestandskunde']);
  assert.equal(b.pipeline.weighted, true);
  assert.equal(b.pipelines.some((p) => p.isLeadInbox), false);
  assert.equal(b.deals[0].rotting, false);
});

test('US-C01.10: owner, persons of the company and source on create and update; ownerId filters', () => {
  const w = book();
  member(w, 'user_anna');
  person(w, 'ct_p1');
  person(w, 'ct_other', 'ct_nobody');
  const d = deal(w, 'Messestand 2027', 90000, { ownerId: 'user_anna', participantIds: ['ct_p1'], source: 'Messe' });
  assert.equal(d.deal.ownerId, 'user_anna');
  assert.deepEqual(d.deal.participantIds, ['ct_p1']);
  assert.equal(d.deal.source, 'Messe');
  deal(w, 'Ohne Verantwortung', 10000);
  assert.deepEqual(board(w, { ownerId: 'user_anna' }).deals.map((x) => x.id), [d.dealId]);
  assert.equal(w.run('deals_update', { dealId: d.dealId, patch: { ownerId: 'user_ghost' }, idempotencyKey: w.key('du') }).error, 'invalid_input');
  const wrongPerson = w.run('deals_update', { dealId: d.dealId, patch: { participantIds: ['ct_other'] }, idempotencyKey: w.key('du') });
  assert.equal(wrongPerson.error, 'invalid_input');
  assert.equal(wrongPerson.field, 'participantIds[0]');
  assert.equal(w.run('deals_update', { dealId: d.dealId, patch: { source: 'Zufall' }, idempotencyKey: w.key('du') }).field, 'source');
  const cleared = w.must('deals_update', { dealId: d.dealId, patch: { ownerId: null, source: null }, idempotencyKey: w.key('du') });
  assert.equal(cleared.deal.ownerId, null);
  assert.equal(cleared.deal.source, null);
  const trail = w.must('deals_history', { dealId: d.dealId }).history.filter((h) => h.field === 'ownerId');
  assert.deepEqual(trail.map((h) => [h.from, h.to]), [['user_anna', null]]);
});

test('US-C01.11: deals_delete is off by default; on, a deal with any link answers has_links and a bare one goes', () => {
  const w = book();
  const bare = deal(w, 'Irrtum', 1000);
  assert.equal(w.run('deals_delete', { dealId: bare.dealId, idempotencyKey: w.key('dd') }).error, 'invalid_state');
  set(w, 'deals.allow_delete', 'on');
  const edited = deal(w, 'Bearbeitet', 2000);
  w.must('deals_update', { dealId: edited.dealId, patch: { title: 'Bearbeitet 2' }, idempotencyKey: w.key('du') });
  const refused = w.run('deals_delete', { dealId: edited.dealId, idempotencyKey: w.key('dd') });
  assert.equal(refused.error, 'has_links');
  assert.deepEqual(refused.links, ['history']);
  const called = deal(w, 'Angerufen', 3000);
  w.must('deals_log_activity', { dealId: called.dealId, kind: 'call', body: 'Kurz telefoniert', idempotencyKey: w.key('la') });
  assert.deepEqual(w.run('deals_delete', { dealId: called.dealId, idempotencyKey: w.key('dd') }).links, ['activity']);
  const gone = w.must('deals_delete', { dealId: bare.dealId, idempotencyKey: w.key('dd') });
  assert.equal(gone.deletedDealId, bare.dealId);
  assert.equal(w.store.db.prepare('SELECT COUNT(*) AS n FROM deal WHERE id = ?').get(bare.dealId).n, 0);
  assert.equal(w.run('deals_delete', { dealId: bare.dealId, idempotencyKey: w.key('dd') }).error, 'not_found');
});

test('US-C01.15: an unweighted pipeline sums full values on the board and in C03; rotDays marks an idle card', () => {
  const w = book();
  const d = deal(w, 'Grosser Umbau', 100000);
  const b = board(w);
  assert.equal(b.weightedTotalMinor, 10000, 'Lead at 10 %');
  w.must('pipelines_upsert', { pipelineId: b.pipeline.id, weighted: false, idempotencyKey: w.key('pu') });
  const after = board(w);
  assert.equal(after.pipeline.weighted, false);
  assert.equal(after.weightedTotalMinor, 100000);
  assert.equal(w.must('forecast_weighted_pipeline', {}).totalWeightedMinor, 100000);
  assert.equal(w.must('forecast_revenue', { horizonMonths: 3 }).totalWeightedOpenMinor, 100000);
  // The clock is fixed; a deal created 40 days before it sits idle in a stage that allows 30.
  w.store.db.prepare('UPDATE deal SET created_at = ? WHERE id = ?').run('2026-06-06T00:00:00.000Z', d.dealId);
  w.must('pipeline_stages_upsert', { pipelineId: b.pipeline.id, stageId: d.deal.stageId, rotDays: 30, idempotencyKey: w.key('ps') });
  const card = board(w).deals[0];
  assert.equal(card.idleDays, 40);
  assert.equal(card.rotting, true);
  assert.equal(w.run('pipeline_stages_upsert', { pipelineId: b.pipeline.id, stageId: d.deal.stageId, rotDays: 0, idempotencyKey: w.key('ps') }).error, 'invalid_input');
  w.must('pipeline_stages_upsert', { pipelineId: b.pipeline.id, stageId: d.deal.stageId, rotDays: null, idempotencyKey: w.key('ps') });
  assert.equal(board(w).deals[0].rotting, false);
});

test('US-C01.16: the lead inbox exists only under deals.leads = on; a lead moves into a pipeline keeping its id', () => {
  const w = book();
  const sale = deal(w, 'Bestehender Deal', 50000);
  assert.equal(w.run('deals_create', { contactId: w.contactId, title: 'Anfrage', valueMinor: 0, lead: true, idempotencyKey: w.key('dc') }).error, 'invalid_state');
  set(w, 'deals.leads', 'on');
  const lead = deal(w, 'Anfrage Website', 0, { lead: true });
  const b = board(w);
  assert.equal(b.pipeline.id, sale.deal.pipelineId, 'the inbox is never the default board');
  const inbox = b.pipelines.find((p) => p.isLeadInbox);
  assert.ok(inbox, 'the inbox is in the picker');
  assert.equal(lead.deal.pipelineId, inbox.id);
  const moved = w.must('deals_move', { dealId: lead.dealId, pipelineId: sale.deal.pipelineId, idempotencyKey: w.key('dm') });
  assert.equal(moved.deal.pipelineId, sale.deal.pipelineId);
  assert.equal(moved.deal.id, lead.dealId);
  const stages = board(w).stages;
  const won = stages.find((s) => s.outcome === 'won');
  const second = deal(w, 'Zweite Anfrage', 0, { lead: true });
  assert.equal(w.run('deals_move', { dealId: second.dealId, pipelineId: sale.deal.pipelineId, stageId: won.id, idempotencyKey: w.key('dm') }).error, 'terminal_stage_use_mark');
  assert.ok(w.must('deals_history', { dealId: lead.dealId }).history.some((h) => h.field === 'pipelineId'));
  set(w, 'deals.leads', 'off');
  assert.equal(board(w).pipelines.some((p) => p.isLeadInbox), false, 'off shows no inbox');
});

test('US-C01.17: under deals.lost_reason_required = on a lost mark names a reason', () => {
  const w = book();
  const d = deal(w);
  set(w, 'deals.lost_reason_required', 'on');
  const refused = w.run('deals_mark', { dealId: d.dealId, status: 'lost', idempotencyKey: w.key('mk') });
  assert.equal(refused.error, 'invalid_input');
  assert.equal(refused.field, 'lostReason');
  w.must('deals_mark', { dealId: d.dealId, status: 'lost', lostReason: 'Preis', idempotencyKey: w.key('mk') });
});

test('US-C01.19: deals_merge is off by default; on, it moves activities and the quote link and archives the second deal', () => {
  const w = book();
  const a = deal(w, 'Umbau Praxis', 60000);
  const b = deal(w, 'Umbau Praxis (doppelt)', 60000);
  assert.equal(w.run('deals_merge', { survivorId: a.dealId, mergedId: b.dealId, reason: 'doppelt erfasst', idempotencyKey: w.key('mg') }).error, 'merge_disabled');
  set(w, 'deals.allow_merge', 'on');
  w.must('deals_log_activity', { dealId: b.dealId, kind: 'call', body: 'Rückruf vereinbart', idempotencyKey: w.key('la') });
  w.store.db.prepare(`INSERT INTO document (id, workspace_id, type, status, contact_id, currency, created_at) VALUES ('doc_q1', ?, 'quote', 'draft', ?, 'CHF', '2026-07-01')`).run(w.workspaceId, w.contactId);
  w.store.db.prepare('UPDATE deal SET quote_id = ? WHERE id = ?').run('doc_q1', b.dealId);
  assert.equal(w.run('deals_merge', { survivorId: a.dealId, mergedId: b.dealId, idempotencyKey: w.key('mg') }).field, 'reason');
  assert.equal(w.run('deals_merge', { survivorId: a.dealId, mergedId: a.dealId, reason: 'x', idempotencyKey: w.key('mg') }).error, 'invalid_input');
  const merged = w.must('deals_merge', { survivorId: a.dealId, mergedId: b.dealId, reason: 'doppelt erfasst', idempotencyKey: w.key('mg') });
  assert.equal(merged.quoteMoved, true);
  assert.ok(merged.movedActivities >= 2, 'the call and the creation note');
  const rows = w.store.db.prepare('SELECT id, quote_id, archived_at, merged_into FROM deal WHERE id IN (?, ?) ORDER BY id').all(a.dealId, b.dealId);
  const [survivor, second] = rows[0].id === a.dealId ? rows : [rows[1], rows[0]];
  assert.equal(survivor.quote_id, 'doc_q1');
  assert.equal(second.quote_id, null);
  assert.equal(second.merged_into, a.dealId);
  assert.notEqual(second.archived_at, null);
  assert.ok(w.must('deals_history', { dealId: a.dealId }).history.some((h) => h.field === 'mergeReason' && h.to === 'doppelt erfasst'));
  assert.equal(w.run('deals_merge', { survivorId: a.dealId, mergedId: b.dealId, reason: 'nochmals', idempotencyKey: w.key('mg') }).error, 'already_merged');
});

test('US-C01.19: a replay of deals_merge with the same key answers the first result; a fresh key answers already_merged', () => {
  const w = book();
  const a = deal(w, 'Umbau Praxis', 60000);
  const b = deal(w, 'Umbau Praxis (doppelt)', 60000);
  set(w, 'deals.allow_merge', 'on');
  const input = { survivorId: a.dealId, mergedId: b.dealId, reason: 'doppelt erfasst', idempotencyKey: w.key('mg') };
  const first = w.must('deals_merge', input);
  assert.deepEqual(w.must('deals_merge', input), first);
  assert.equal(w.run('deals_merge', { ...input, idempotencyKey: w.key('mg') }).error, 'already_merged');
});

test('US-C01.20: an own activity type stores its base kind and its label; a label off the list is refused', () => {
  const w = book();
  const d = deal(w);
  set(w, 'deals.activity_types', 'Notiz; Anruf; Besichtigung=meeting; Kaputt=dance');
  const logged = w.must('deals_log_activity', { dealId: d.dealId, type: 'Besichtigung', body: 'Laden besichtigt', idempotencyKey: w.key('la') });
  assert.equal(logged.activity.typeLabel, 'Besichtigung');
  const stored = w.store.db.prepare('SELECT kind, type_label FROM contact_activity WHERE id = ?').get(logged.activity.id);
  assert.deepEqual({ ...stored }, { kind: 'meeting', type_label: 'Besichtigung' });
  assert.equal(w.run('deals_log_activity', { dealId: d.dealId, type: 'Kaputt', body: 'x', idempotencyKey: w.key('la') }).field, 'type');
  assert.equal(w.run('deals_log_activity', { dealId: d.dealId, type: 'Besichtigung', kind: 'call', body: 'x', idempotencyKey: w.key('la') }).field, 'kind');
  assert.deepEqual(board(w).activityTypes.map((t) => t.label), ['Notiz', 'Anruf', 'Besichtigung']);
  const timeline = board(w, { includeTimeline: true }).deals[0].timeline;
  assert.equal(timeline.find((t) => t.id === logged.activity.id).typeLabel, 'Besichtigung');
});

test('US-C03.9: forecast_revenue.dateField places deals by expected close (default), closed_at, or refuses an unknown field', () => {
  const w = book();
  deal(w, 'Später', 100000, { expectedCloseOn: '2026-09-15' });
  const byClose = w.must('forecast_revenue', { horizonMonths: 4 });
  assert.equal(byClose.dateField, 'expected_close');
  assert.equal(byClose.rows.find((r) => r.periodKey === '2026-09').weightedOpenMinor, 10000);
  assert.deepEqual(byClose.openDeals.map((d) => [d.title, d.periodKey, d.weightedMinor]), [['Später', '2026-09', 10000]], 'fc-board: the cards behind the figure');
  const byClosed = w.must('forecast_revenue', { horizonMonths: 4, dateField: 'closed_at' });
  assert.equal(byClosed.rows[0].weightedOpenMinor, 10000, 'an open deal has no close day: the first period');
  const bad = w.run('forecast_revenue', { horizonMonths: 4, dateField: 'lieblingsfarbe' });
  assert.equal(bad.error, 'invalid_input');
  assert.equal(bad.field, 'dateField');
});

test('US-C01.11 integrity: a deal linked only through document.deal_id refuses the delete', () => {
  const w = book();
  set(w, 'deals.allow_delete', 'on');
  const d = deal(w, 'Nur verknüpft', 5000);
  w.store.db
    .prepare(`INSERT INTO document (id, workspace_id, type, status, contact_id, currency, created_at, deal_id) VALUES ('doc_back', ?, 'quote', 'draft', ?, 'CHF', '2026-07-01', ?)`)
    .run(w.workspaceId, w.contactId, d.dealId);
  const refused = w.run('deals_delete', { dealId: d.dealId, idempotencyKey: w.key('dd') });
  assert.equal(refused.error, 'has_links');
  assert.deepEqual(refused.links, ['document']);
  assert.equal(w.store.db.prepare('SELECT COUNT(*) AS n FROM deal WHERE id = ?').get(d.dealId).n, 1, 'nothing deleted');
});

test('US-C01.19 integrity: after a merge no link row names the merged deal; its own history stays', () => {
  // D00 US-D00.55 (c): a deal line in a VAT-registered book states its code (tax_code_required otherwise).
  const w = book();
  set(w, 'deals.allow_merge', 'on');
  const a = deal(w, 'Umbau Praxis', 60000);
  const b = w.must('deals_create', {
    contactId: w.contactId,
    title: 'Umbau Praxis (doppelt)',
    lines: [{ description: 'Planung', quantityMilli: 1000, unitPriceMinor: 20000, taxCode: 'UST81' }],
    idempotencyKey: w.key('dc'),
  });
  w.must('deals_log_activity', { dealId: b.dealId, kind: 'call', body: 'Rückruf', idempotencyKey: w.key('la') });
  w.store.db
    .prepare(`INSERT INTO document (id, workspace_id, type, status, contact_id, currency, created_at, deal_id) VALUES ('doc_inv', ?, 'invoice', 'draft', ?, 'CHF', '2026-07-01', ?)`)
    .run(w.workspaceId, w.contactId, b.dealId);
  w.store.db
    .prepare(`INSERT INTO task (id, workspace_id, title, assignee_user_id, created_by_user_id, status, entity_kind, entity_id, created_at, updated_at) VALUES ('task_m', ?, 'Nachfassen', 'user_1', 'user_1', 'open', 'deal', ?, '2026-07-01', '2026-07-01')`)
    .run(w.workspaceId, b.dealId);
  const merged = w.must('deals_merge', { survivorId: a.dealId, mergedId: b.dealId, reason: 'doppelt erfasst', idempotencyKey: w.key('mg') });
  assert.equal(merged.movedDocuments, 1);
  assert.equal(merged.linesMoved, 1);
  const db = w.store.db;
  const left = {
    document: db.prepare('SELECT COUNT(*) AS n FROM document WHERE deal_id = ?').get(b.dealId).n,
    activity: db.prepare('SELECT COUNT(*) AS n FROM contact_activity WHERE deal_id = ?').get(b.dealId).n,
    task: db.prepare(`SELECT COUNT(*) AS n FROM task WHERE entity_kind = 'deal' AND entity_id = ?`).get(b.dealId).n,
    line: db.prepare('SELECT COUNT(*) AS n FROM deal_line WHERE deal_id = ?').get(b.dealId).n,
    quote: db.prepare('SELECT COUNT(*) AS n FROM deal WHERE id = ? AND quote_id IS NOT NULL').get(b.dealId).n,
  };
  assert.deepEqual(left, { document: 0, activity: 0, task: 0, line: 0, quote: 0 });
  const survivor = db.prepare('SELECT value_minor FROM deal WHERE id = ?').get(a.dealId);
  assert.equal(survivor.value_minor, 80000, 'its own value as a text line plus the moved line');
  assert.ok(db.prepare('SELECT COUNT(*) AS n FROM deal_history WHERE deal_id = ?').get(b.dealId).n > 0, 'the merged deal keeps its history');
});

test('US-C01.19 integrity: a quote on either link side of both deals refuses the merge', () => {
  const w = book();
  set(w, 'deals.allow_merge', 'on');
  const a = deal(w, 'A', 1000);
  const b = deal(w, 'B', 1000);
  const ins = w.store.db.prepare(`INSERT INTO document (id, workspace_id, type, status, contact_id, currency, created_at, deal_id) VALUES (?, ?, 'quote', 'draft', ?, 'CHF', '2026-07-01', ?)`);
  ins.run('doc_qa', w.workspaceId, w.contactId, a.dealId);
  ins.run('doc_qb', w.workspaceId, w.contactId, b.dealId);
  const refused = w.run('deals_merge', { survivorId: a.dealId, mergedId: b.dealId, reason: 'doppelt', idempotencyKey: w.key('mg') });
  assert.equal(refused.error, 'invalid_input');
  assert.match(refused.reason, /quote/);
});
